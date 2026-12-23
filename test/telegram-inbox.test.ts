import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {runServingBatch,withInboxFixture} from '../src/serving-evaluation.js';
import {InboxRetryAt,InboxTerminal,runInboxWorker,type InboxItem} from '../src/telegram-inbox.js';
import {TelegramError,TelegramGroupBot,TelegramNetworkError,telegramDocument,telegramInboxBatch,type TelegramUpdate} from '../src/telegram.js';
import {MemoryStore,PostgresStore} from '../src/store.js';
import {GroupChat} from '../src/group-chat.js';
import {anthropicMessage} from '../src/anthropic.js';
import {readServingReport} from '../src/serving-report.js';

const url=process.env.CHAT_TEST_DATABASE_URL;
const bot={id:999,username:'TestBot'},groups=new Set(['-123']);
function update(id:number,user:number,text='/ask вопрос',chat=-123):TelegramUpdate{
  return {update_id:id,message:{message_id:id,date:Math.floor(Date.now()/1000),chat:{id:chat,type:'group'},from:{id:user},text}};
}
test('inbox groups by conversation and checkpoints filtered Telegram input',()=>{
  const text=update(10,7),stats=update(11,7,'/summary_stats'),other=update(12,8),foreign=update(13,7,'/ask вопрос',-456);
  const old=update(7,7),invalid={update_id:14,message:{date:false}};
  const {items,next}=telegramInboxBatch([old,text,stats,other,foreign,invalid],10,bot,groups);
  assert.equal(next,15);
  assert.deepEqual(items.map(item=>item.kind),['ai','fast','ai']);
  assert.equal(items[0].lane,items[1].lane);
  assert.notEqual(items[0].lane,items[2].lane);
});

test('acceptance and offsets are atomic; expired leases and concurrent claims preserve FIFO',{
  skip:!url,timeout:20000
},async()=>withInboxFixture(url!,async({inbox,state,admin,schema})=>{
  const {items,next}=telegramInboxBatch([update(10,7),update(11,7,'/summary_stats'),update(12,8)],0,bot,groups);
  const key=String(bot.id);
  const malformed={...items[0],kind:'broken'} as unknown as InboxItem;
  await assert.rejects(inbox.accept(key,[items[0],malformed],next));
  assert.equal(await state.offset(key),0);
  assert.equal(await inbox.claim(key,'ai'),undefined);
  await inbox.accept(key,items,next);
  await inbox.accept(key,items,next);
  assert.equal(await state.offset(key),13);
  const jobs=await Promise.all([inbox.claim(key,'ai'),inbox.claim(key,'ai'),inbox.claim(key,'ai')]);
  const picked=jobs.filter(job=>job!==undefined).sort((a,b)=>a.updateId-b.updateId);
  assert.deepEqual(picked.map(job=>job.updateId),[10,12]);
  assert.equal(await inbox.claim(key,'fast'),undefined);
  const [first,other]=picked;
  await inbox.finish(key,other,{status:'done'});
  await admin.query(`UPDATE ${schema}.telegram_bot_inbox SET lease_until=now()-interval '1 second' WHERE update_id=10`);
  const recovered=await inbox.claim(key,'ai');
  assert.equal(recovered?.updateId,10);
  assert.equal(recovered?.attempts,2);
  assert.notEqual(recovered?.token,first.token);
  assert.equal(await inbox.finish(key,first,{status:'done'}),false);
  assert.equal(await inbox.renew(key,first),false);
  assert.equal(await inbox.finish(key,recovered!,{status:'done'}),true);
  const fast=await inbox.claim(key,'fast');
  assert.equal(fast?.updateId,11);
  await inbox.finish(key,fast!,{status:'done'});
  const data=await admin.query(`SELECT count(*)::int AS kept FROM ${schema}.telegram_bot_inbox WHERE payload IS NOT NULL`);
  assert.equal(data.rows[0].kept,0);
}));

test('worker retries a deferred head, releases its lane on terminal errors and leaves other lanes free',{
  skip:!url,timeout:20000
},async()=>withInboxFixture(url!,async({inbox,admin,schema})=>{
  const key=String(bot.id),{items,next}=telegramInboxBatch([update(20,7),update(21,7),update(22,8)],0,bot,groups);
  await inbox.accept(key,items,next);
  const stop=new AbortController(),lost=new AbortController(),seen:number[]=[];
  const workers=runInboxWorker({inbox,bot:key,kind:'ai',stop:stop.signal,lost:lost.signal,idleMs:15,log(){},
    async process(entry){
      const id=entry.update_id;
      const repeated=seen.includes(id);
      seen.push(id);
      if(id===20&&!repeated)throw new InboxRetryAt(Date.now()+180,true);
      if(id===20)throw new InboxTerminal();
    }});
  try{for(let i=0;i<80&&seen.length<4;i++)await delay(25);}
  finally{stop.abort();await workers;}
  assert.deepEqual(seen,[20,22,20,21]);
  const {rows}=await admin.query(`SELECT update_id::int AS id,status,attempts FROM ${schema}.telegram_bot_inbox ORDER BY update_id`);
  assert.deepEqual(rows,[{id:20,status:'failed',attempts:1},{id:21,status:'done',attempts:1},{id:22,status:'done',attempts:1}]);
}));

test('AI waits for prior archive input in its topic and can serve another topic meanwhile',{
  skip:!url,timeout:20000
},async()=>withInboxFixture(url!,async({inbox})=>{
  const key=String(bot.id);
  const {items,next}=telegramInboxBatch([update(30,8,'Встреча в 19:00'),update(31,7,'/summary'),
    update(32,7,'/summary',-456)],0,bot,new Set(['-123','-456']));
  assert.equal(items[0].kind,'archive');
  await inbox.accept(key,items,next);
  const other=await inbox.claim(key,'ai');
  assert.equal(other?.updateId,32);
  await inbox.finish(key,other!,{status:'done'});
  assert.equal(await inbox.claim(key,'ai'),undefined);
  const first=await inbox.claim(key,'fast');
  assert.equal(first?.updateId,30);
  assert.equal(await inbox.claim(key,'ai'),undefined);
  await inbox.finish(key,first!,{status:'done'});
  assert.equal((await inbox.claim(key,'ai'))?.updateId,31);
}));

test('two actual inbox workers run different Telegram dialogues in parallel and preserve their history',{
  skip:!url,timeout:25000
},async()=>withInboxFixture(url!,async({inbox})=>{
  const report=await runServingBatch(inbox,2,100,2,3);
  assert.equal(report.delivered,6);
  assert.equal(report.calls,6);
  assert.equal(report.peak,2);
  assert.equal(report.failed,0);
  assert.deepEqual(report.outOfOrder,[]);
}));

test('queued replies reuse the outbox on Telegram rate limits and do not replay uncertain sends',{
  skip:!url,timeout:20000
},async()=>withInboxFixture(url!,async({inbox,state,conversations,admin,schema})=>{
  const entries=[update(40,7,'/ask Первый'),update(41,7,'/ask Второй')],key=String(bot.id);
  const {items,next}=telegramInboxBatch(entries,0,bot,groups);
  const store=new MemoryStore();
  for(const entry of entries)await store.enqueue([telegramDocument(entry.message!)!]);
  await store.work();
  await inbox.accept(key,items,next);
  const attempts:number[]=[];
  let calls=0;
  const stop=new AbortController(),lost=new AbortController();
  const worker=runInboxWorker({inbox,bot:key,kind:'ai',stop:stop.signal,lost:lost.signal,idleMs:20,log(){},
    async process(entry,signal){
      await new TelegramGroupBot({identity:bot,groups,store,state,conversations,signal,queued:true,humor:'light',
        generation:{async generate(){calls++;return {answer:'Ответ',sources:[],citations:[]};}},
        api:{async call<T>(method:string,body?:Record<string,unknown>){
          if(method==='sendMessage'){
            const id=(body?.reply_parameters as {message_id:number}).message_id;
            const retry=attempts.includes(id);
            attempts.push(id);
            if(id===40&&!retry)throw new TelegramError(429,0.05);
            if(id===41)throw new TelegramNetworkError(false);
          }
          return {} as T;
        }}
      }).process(entry);
    }});
  try{for(let i=0;i<100&&attempts.length!==3;i++)await delay(30);}
  finally{stop.abort();await worker;}
  assert.deepEqual(attempts,[40,40,41]);
  assert.equal(calls,2);
  assert.equal((await state.delivery(key,40))?.status,'sent');
  assert.equal((await state.delivery(key,41))?.status,'sending');
  const {rows}=await admin.query(`SELECT status FROM ${schema}.telegram_bot_inbox ORDER BY update_id`);
  assert.deepEqual(rows,[{status:'done'},{status:'failed'}]);
}));

test('serving report attributes parallel model calls, retry and delivery, and preserves missing measurements',{
  skip:!url,timeout:25000
},async t=>withInboxFixture(url!,async({inbox,state,conversations,admin,schema,databaseUrl})=>{
  for(const [key,value] of Object.entries({ANTHROPIC_API_KEY:'fake',ANTHROPIC_MODEL:'claude-haiku-5-5'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.mock.method(globalThis,'fetch',async(_url:unknown,init:RequestInit)=>{
    const input=JSON.parse(JSON.parse(String(init.body)).messages[0].content);
    await delay(input.question==='Первый'?60:20);
    if(input.question==='Второй')return new Response('{}',{status:401});
    return Response.json({stop_reason:'end_turn',content:[{type:'text',text:'{"answer":"Ответ"}'}],
      usage:{input_tokens:1000,output_tokens:100,cache_read_input_tokens:200}});
  });
  const key=String(bot.id),entries=[update(50,7,'/ask Первый'),update(51,8,'/ask Второй')];
  const store=new MemoryStore(),ledger=new PostgresStore(databaseUrl);
  try{
    await ledger.init();
    store.recordUsage=event=>ledger.recordUsage(event);
    for(const entry of entries)await store.enqueue([telegramDocument(entry.message!)!]);
    await store.work();
    const {items,next}=telegramInboxBatch(entries,0,bot,groups);
    await inbox.accept(key,items,next);
    await admin.query('SET search_path TO '+schema+',public');
    await admin.query(`INSERT INTO telegram_bot_inbox(bot_id,update_id,lane,scope,kind,status,accepted_at,finished_at)
      VALUES($1,48,'old','test','ai','done',now()-interval '2 days',now()-interval '2 days'),
        ($1,49,'old','test','ai','done',now()-interval '1 minute',now()-interval '1 minute')`,[key]);
    await admin.query("INSERT INTO telegram_bot_deliveries(bot_id,update_id,text,status) VALUES($1,48,'старый','sent'),($1,49,'старый','sent')",[key]);
    await anthropicMessage({messages:[{content:'{"question":"фон"}'}]},store.recordUsage);
    const generation=new GroupChat(store);
    const stop=new AbortController(),lost=new AbortController(),sent:number[]=[];
    let firstSend=true,finished=0;
    const workers=Array.from({length:2},()=>runInboxWorker({inbox,bot:key,kind:'ai',stop:stop.signal,lost:lost.signal,idleMs:15,
      log:line=>{if(line.startsWith('{')&&JSON.parse(line).outcome==='done')finished++;},
      process:(entry,signal)=>new TelegramGroupBot({identity:bot,groups,store,state,conversations,signal,queued:true,humor:'light',generation,
        api:{async call<T>(method:string,body?:Record<string,unknown>){
          if(method==='sendMessage'){
            const id=(body?.reply_parameters as {message_id:number}).message_id;
            if(id===50&&firstSend){firstSend=false;throw new TelegramError(429,0.04);}
            sent.push(id);
          }
          return {} as T;
        }}
      }).process(entry)
    }));
    try{for(let i=0;i<100&&finished<2;i++)await delay(25);}
    finally{stop.abort();await Promise.all(workers);}
    assert.deepEqual(sent.toSorted(),[50,51]);
    assert.deepEqual((await admin.query(`SELECT telegram_update_id::int AS id,call_failed AS failed
      FROM model_usage ORDER BY telegram_update_id NULLS FIRST`)).rows,
      [{id:null,failed:null},{id:50,failed:false},{id:51,failed:true}]);
    const result=await readServingReport(admin,24);
    assert.deepEqual(result.counts,{accepted:3,timedRequests:2,queued:0,running:0,finished:3,failed:0,delivered:3,
      deliveredWithModelCalls:2,finishedWithoutReply:0,generationFailures:1,unconfirmedDeliveries:0,deliveryAttempts:3,deliveryRetries:1});
    for(const stage of Object.values(result.latency)){
      assert.equal(stage.samples,2);
      assert.ok(stage.p95Ms!==null&&stage.p95Ms>=0);
    }
    assert.equal(result.usage.calls,2);
    assert.equal(result.usage.failedCalls,1);
    assert.equal(result.usage.unpricedCalls,1);
    assert.equal(result.usage.estimatedUsd,0.000152);
    assert.equal(result.usage.usdPerDeliveredModelReply,null);
    assert.equal(result.models[0].cacheReadTokens,200);
    assert.equal(result.models[0].inputTokens,1000);
    await admin.query('UPDATE telegram_bot_inbox SET accepted_at=now()-interval \'3 days\' WHERE update_id=51');
    const priced=await readServingReport(admin,24);
    assert.equal(priced.usage.usdPerDeliveredModelReply,0.000152);
    const empty=await readServingReport(admin,24,new Date(Date.now()-10*86400000));
    assert.equal(empty.counts.accepted,0);
    assert.equal(empty.latency.total.p95Ms,null);
    assert.equal(empty.usage.estimatedUsd,null);
    assert.deepEqual(empty.models,[]);
  }finally{await ledger.close();}
}));
