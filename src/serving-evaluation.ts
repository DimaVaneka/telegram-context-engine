import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {MemoryConversations,PostgresConversations} from './conversations.js';
import {MemoryTelegramState,PostgresTelegramState} from './telegram-state.js';
import {MemoryStore} from './store.js';
import {TelegramGroupBot,telegramDocument,telegramInboxBatch,type TelegramUpdate} from './telegram.js';
import {PostgresTelegramInbox,runInboxWorker} from './telegram-inbox.js';

type Fixture={admin:pg.Client;schema:string;databaseUrl:string;inbox:PostgresTelegramInbox;state:PostgresTelegramState;conversations:PostgresConversations};
export async function withInboxFixture<T>(url:string,run:(fixture:Fixture)=>Promise<T>){
  const admin=new pg.Client({connectionString:url}),schema='test_inbox_'+randomUUID().replaceAll('-','');
  const isolated=new URL(url);
  isolated.searchParams.set('options','-csearch_path='+schema+',public');
  const state=new PostgresTelegramState(isolated.href),conversations=new PostgresConversations(isolated.href);
  const inbox=new PostgresTelegramInbox(isolated.href);
  await admin.connect();
  try{
    await admin.query('CREATE SCHEMA '+schema);
    await conversations.init();await state.init();await inbox.init();
    return await run({admin,schema,databaseUrl:isolated.href,inbox,state,conversations});
  }finally{
    await inbox.close();await state.close();await conversations.close();
    try{await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');}
    finally{await admin.end();}
  }
}

function percentile(values:number[],fraction:number){
  return values.length?values.toSorted((a,b)=>a-b)[Math.ceil(values.length*fraction)-1]:null;
}

export async function runServingBatch(inbox:PostgresTelegramInbox,workers:number,modelMs:number,users=4,perUser=3){
  const identity={id:workers,username:'ServingFixtureBot'},bot=String(identity.id),groups=new Set(['-123']);
  const store=new MemoryStore(),conversations=new MemoryConversations(),state=new MemoryTelegramState();
  const updates:TelegramUpdate[]=Array.from({length:users*perUser},(_,i)=>({
    update_id:i+1,message:{message_id:i+1,date:Math.floor(Date.now()/1000),chat:{id:-123,type:'group'},
      from:{id:i%users+10,first_name:'Участник'},text:'/ask Вопрос '+Math.floor(i/users)+' от '+(i%users+10)}
  }));
  for(const entry of updates)await store.enqueue([telegramDocument(entry.message!)!]);
  await store.work();
  const received=new Map<number,number>(),delivered=new Map<number,number>();
  const outOfOrder:number[]=[];
  const jobOutcomes:string[]=[];
  let active=0,peak=0,calls=0;
  const start=Date.now();
  const {items,next}=telegramInboxBatch(updates,0,identity,groups);
  await inbox.accept(bot,items,next);
  const stop=new AbortController(),lost=new AbortController();
  const jobs=Array.from({length:workers},()=>runInboxWorker({inbox,bot,kind:'ai',stop:stop.signal,lost:lost.signal,idleMs:20,
    log:line=>{if(line.startsWith('{'))jobOutcomes.push(JSON.parse(line).outcome);},process:async(update,signal)=>{
      received.set(update.update_id,Date.now()-start);
      const handler=new TelegramGroupBot({identity,groups,store,conversations,state,signal,queued:true,humor:'light',
        generation:{async generate(question,_query,history){
          const expected=Number(question.split(' ')[1]);
          if(history.length!==expected)outOfOrder.push(update.update_id);
          calls++;
          active++;
          peak=Math.max(peak,active);
          try{await delay(modelMs,undefined,{signal});}
          finally{active--;}
          return {answer:'Ответ на '+question,sources:[],citations:[]};
        }},
        api:{async call<T>(method:string,body?:Record<string,unknown>){
          if(method==='sendMessage'){
            const reply=body?.reply_parameters as {message_id:number};
            if(delivered.has(reply.message_id))outOfOrder.push(reply.message_id);
            delivered.set(reply.message_id,Date.now()-start);
          }
          return {} as T;
        }}
      });
      await handler.process(update);
    }}));
  try{
    while(delivered.size<updates.length&&Date.now()-start<20000)await delay(20);
  }finally{stop.abort();await Promise.all(jobs);}
  return {workers,requests:updates.length,delivered:delivered.size,calls,peak,outOfOrder,
    failed:jobOutcomes.filter(outcome=>outcome==='failed').length,
    p50QueueMs:percentile([...received.values()],0.5),p95QueueMs:percentile([...received.values()],0.95),
    p50ResponseMs:percentile([...delivered.values()],0.5),p95ResponseMs:percentile([...delivered.values()],0.95)};
}
