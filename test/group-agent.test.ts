import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {groupAgent,parseDue} from '../src/group-agent.js';
import {MemoryStore} from '../src/store.js';
import {formatBotTime,type Draft} from '../src/reminders.js';

function setup(t:TestContext,respond:(body:any)=>{name:string;input:unknown}){
  const key=process.env.ANTHROPIC_API_KEY,model=process.env.ANTHROPIC_MODEL;
  process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
  t.after(()=>{
    if(key===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=key;
    if(model===undefined)delete process.env.ANTHROPIC_MODEL;else process.env.ANTHROPIC_MODEL=model;
  });
  const calls:string[]=[],drafts:Draft[]=[],store=new MemoryStore(),now=Date.now();
  const tomorrow=formatBotTime(new Date(now+86400000)).slice(0,10);
  t.mock.method(globalThis,'fetch',async(url:string|URL,init:RequestInit)=>{
    const hostname=new URL(url).hostname;
    if(hostname==='geocoding-api.open-meteo.com'){
      assert.equal(new URL(url).searchParams.get('name'),'Осло');
      return Response.json({results:[{name:'Осло',country:'Норвегия',latitude:59.91,longitude:10.75}]});
    }
    if(hostname==='api.open-meteo.com')return Response.json({daily:{time:[tomorrow],temperature_2m_min:[2],temperature_2m_max:[5],precipitation_probability_max:[20]}});
    assert.equal(hostname,'api.anthropic.com');
    const tool=respond(JSON.parse(String(init.body)));calls.push(tool.name);
    return Response.json({stop_reason:'tool_use',content:[{type:'tool_use',id:'t'+calls.length,...tool}],
      usage:{input_tokens:100,output_tokens:20}});
  });
  const options={store,now,chat:'123',owner:{bot:'999',group:'-123',thread:'9',user:'7'},before:10,update:10,
    book:{async draft(_owner:unknown,_update:number,d:Draft){
      drafts.push(d);
      return {id:'1234567890',group_id:'-123',thread_id:'9',kind:d.kind,body:d.body,due_at:d.due,
        available_at:d.due,status:'draft',attempts:0};
    }}};
  const seed=async()=>{
    const base={chat:'123',telegramChatId:'-123',messageId:'8',author:'Паша',threadId:'9',date:new Date(now-30000).toISOString()};
    await store.enqueue([
      {title:'Чат',text:'Решили сыграть в покер '+tomorrow+' в 19:00.',metadata:base},
      {title:'Чужая тема',text:'Чужой секрет',metadata:{...base,messageId:'9',threadId:'3'}},
      {title:'Чужая группа',text:'Другая встреча',metadata:{...base,messageId:'7',chat:'456'}}
    ]);
    await store.work();
  };
  return {calls,drafts,options,tomorrow,seed};
}

test('agent uses scoped evidence and weather, then creates an unconfirmed draft two hours before the cited event',async t=>{
  const f=setup(t,body=>{
    const names=body.tools.map((x:any)=>x.name);
    if(!f.calls.length){
      assert.deepEqual(names,['search_messages','clarify']);
      return {name:'search_messages',input:{query:'покер'}};
    }
    const last=body.messages.at(-1).content[0].content;
    if(f.calls.length===1){
      assert.match(last,/19:00/);
      assert.doesNotMatch(last,/Чужой секрет|Другая встреча/);
      assert.deepEqual(names,['forecast','clarify']);
      return {name:'forecast',input:{city:'Осло',date:f.tomorrow}};
    }
    assert.deepEqual(names,['propose','clarify']);
    assert.match(last,/20%/);
    return {name:'propose',input:{at:f.tomorrow+' 19:00',text:'Покер',sourceIds:['8']}};
  });
  await f.seed();
  const result=await groupAgent({...f.options,question:'Вспомни, когда играем в покер, проверь погоду в Осло и напомни за два часа до игры'});
  assert.deepEqual(f.calls,['search_messages','forecast','propose']);
  assert.equal(f.drafts.length,1);
  assert.equal(formatBotTime(f.drafts[0].due),f.tomorrow+' 17:00');
  assert.match(result.answer,/20%/);
  assert.match(result.answer,/#8 /);
  assert.match(result.answer,/\/confirm 1234567890/);
});

test('agent rejects tools outside the allowed set and uses the confirmed start from the cited source',async t=>{
  const f=setup(t,body=>{
    if(!f.calls.length)return {name:'propose',input:{at:f.tomorrow+' 19:00',text:'Покер',sourceIds:[]}};
    if(body.tools.some((x:any)=>x.name==='search_messages'))return {name:'search_messages',input:{query:'покер'}};
    return {name:'propose',input:{at:f.tomorrow+' 18:00',text:'Покер',sourceIds:['8']}};
  });
  await f.seed();
  assert.match((await groupAgent({...f.options,question:'Погода в Осло завтра'})).answer,/параметры/);
  assert.equal(f.drafts.length,0);
  const result=await groupAgent({...f.options,question:'Найди время покера и напомни за час до игры'});
  assert.match(result.answer,/\/confirm 1234567890/);
  assert.equal(f.drafts.length,1);
  assert.equal(formatBotTime(f.drafts[0].due),f.tomorrow+' 18:00');
});

test('forecast requests without a city ask for clarification',async t=>{
  const f=setup(t,()=>({name:'forecast',input:{city:'Осло',date:f.tomorrow}}));
  const result=await groupAgent({...f.options,question:'Какая погода завтра?'});
  assert.match(result.answer,/Укажи город/);
  assert.equal(f.drafts.length,0);
});

test('date bounds use UTC+3 and reject invalid calendar dates',()=>{
  const now=Date.parse('2026-03-16T20:50:00Z');
  assert.equal(parseDue('2026-03-17 01:00',now)?.toISOString(),'2026-03-16T22:00:00.000Z');
  assert.equal(parseDue('+30',now)?.toISOString(),'2026-03-16T21:20:00.000Z');
  for(const time of ['2026-03-16 20:00','2026-04-31 13:15','2026-04-01 24:00','+0','+999999'])
    assert.equal(parseDue(time,now),undefined);
});

async function eventHistory(f:ReturnType<typeof setup>,second:string){
  const metadata={chat:'123',telegramChatId:'-123',threadId:'9',author:'Паша',
    date:new Date(f.options.now-3600000).toISOString()};
  await f.options.store.enqueue([
    {title:'Покер',text:'Покер по плану '+f.tomorrow+' в 19:00.',metadata:{...metadata,messageId:'5'}},
    {title:'Покер',text:second,metadata:{...metadata,messageId:'6'}}
  ]);
  await f.options.store.work();
}

test('reminder uses the later confirmed time even if Claude proposes the old one',async t=>{
  const f=setup(t,body=>{
    if(!f.calls.length)return {name:'search_messages',input:{query:'покер'}};
    assert.match(body.messages.at(-1).content[0].content,/confirmedUpdate/);
    return {name:'propose',input:{at:f.tomorrow+' 19:00',text:'Покер в 19:00',sourceIds:['5']}};
  });
  await eventHistory(f,'Поправка. Покер перенесли с 19:00 на 20:30.');
  const result=await groupAgent({...f.options,question:'Найди время покера и напомни за час до игры'});
  assert.equal(f.drafts.length,1);
  assert.equal(formatBotTime(f.drafts[0].due),f.tomorrow+' 19:30');
  assert.match(result.answer,/#6/);
  assert.match(result.answer,/Напоминание на .* 19:30/);
});

test('reminder stops at cancellation or conflicting times in the same topic',async t=>{
  for(const [text,expected] of [
    ['Покер отменили.','Событие отменено'],
    ['Покер по плану завтра в 20:30.','нет однозначного']
  ])await t.test(text,async sub=>{
    const f=setup(sub,()=>({name:'search_messages',input:{query:'покер'}}));
    await eventHistory(f,text);
    const result=await groupAgent({...f.options,question:'Найди время покера и напомни за час до игры'});
    assert.deepEqual(f.calls,['search_messages']);
    assert.equal(f.drafts.length,0);
    assert.ok(result.answer.includes(expected));
    assert.match(result.answer,/#6/);
  });
});
