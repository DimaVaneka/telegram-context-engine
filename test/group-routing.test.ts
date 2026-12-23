import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {GroupChat} from '../src/group-chat.js';
import {MemoryStore} from '../src/store.js';
import {usageEvent} from '../src/usage.js';
import {routeQuestion,activityAnswer} from '../src/group-routing.js';
import {botDayStart} from '../src/reminders.js';
import {telegramQuestion} from '../src/telegram.js';

const bot={id:999,username:'TestBot'};
function classify(text:string){
  const request=telegramQuestion({message_id:21,date:123,chat:{id:-123,type:'group'},from:{id:123},text},bot);
  return request&&routeQuestion(request);
}
test('routing honors explicit commands and only interprets addressed, supported intents',()=>{
  const examples:Record<string,string[]>={
    stats:['/stats','/stats@TestBot неделя','/ask кто больше всех написал сообщений вчера?','/ask Кто вчера больше всех писал?',
      '@TestBot, кто писал больше всех за неделю?','@TestBot сколько сообщений сегодня?','@TestBot топ участников за всё время'],
    'stats-help':['/stats 2018','/stats без границ','@TestBot кто больше всех писал за месяц?'],
    summary:['/summary','/summary@TestBot Свадьба','@TestBot О чём мы договорились?', '/ask подведи итоги обсуждения'],
    analysis:['/analyze что изменилось?','@TestBot, проанализируй, как изменился Никита за два года',
      '/ask Сравни поездки за два года', '@TestBot как менялась наша компания?'],
    chat:['@TestBot Привет!', '/joke сравни Колю и Петю', '/ask Расскажи шутку про анализ',
      '@TestBot кто вчера больше всех писал о футболе?', '/ask сколько сообщений написал Петя?', '/ask не анализируй это'],
    meme:['/meme сравни наши встречи']
  };
  for(const [kind,queries] of Object.entries(examples))for(const query of queries)assert.equal(classify(query)?.kind,kind,query);
  assert.deepEqual(classify('/summary@TestBot ДР Коли'),{kind:'summary',topic:'ДР Коли'});
  assert.deepEqual(classify('@TestBot О чём договорились по поводу поездки?'),{kind:'summary',topic:'поездки'});
  assert.deepEqual(classify('/stats за всё время'),{kind:'stats',period:'all'});
  for(const text of ['кто вчера больше всех писал?','/analyze@OtherBot вопрос','/stats@OtherBot'])assert.equal(classify(text),undefined);
});

test('UTC+3 calendar window excludes midnight, other chats, callbacks, bots and repeated chunks',async()=>{
  const store=new MemoryStore();
  const scope={before:12,chat:'123',telegramChatId:'-123',threadId:'77',botAuthorId:'user999'};
  const now=Date.parse('2026-03-01T21:05:00Z');
  assert.equal(new Date(botDayStart(now)).toISOString(),'2026-03-01T21:00:00.000Z');
  const doc=(id:number,author:string,authorId:string,date:string,text='текст',metadata={})=>({title:'Чат',text,source:{authorId},
    metadata:{author,date,chat:'123',telegramChatId:'-123',threadId:'77',messageId:String(id),...metadata}});
  const yesterday='2026-03-01T20:59:59.000Z';
  await store.enqueue([
    doc(1,'Раньше','user2','2026-02-28T20:59:59.000Z'),
    doc(2,'Ира','user1','2026-02-28T21:00:00.000Z','а'.repeat(5000)),
    doc(3,'Ирина','user1',yesterday),doc(4,'Ирина','user2',yesterday),
    doc(5,'Бот','user999',yesterday),doc(6,'Маша','user3',yesterday,'/ask '+'a'.repeat(2100)),
    doc(7,'Чужой','user4',yesterday,'реплика',{threadId:'4'}),
    doc(8,'Посторонний','user4',yesterday,'реплика',{chat:'345'}),
    doc(9,'Лена','user5','2026-03-01T21:00:00.000Z'),
    doc(12,'Я','user6','2026-03-01T21:05:00.000Z'),
  ]);await store.work();
  const result=await activityAnswer(store,scope,'yesterday',now);
  assert.match(result.answer,/сообщений — 3 · авторов — 2/);
  assert.match(result.answer,/Ирина — 2/);
  assert.match((await activityAnswer(store,scope,'today',now)).answer,/сообщений — 1/);
  assert.match((await activityAnswer(store,scope,'week',now)).answer,/сообщений — 5/);
  assert.equal((await store.usage()).calls,0);
});

function setup(t:TestContext,status=200){
  const config={ANTHROPIC_API_KEY:'test',ANTHROPIC_MODEL:'claude-haiku-5-5',TELEGRAM_ANALYSIS_MODEL:'claude-sonnet-5-5',TELEGRAM_ANALYSIS_DAILY_LIMIT:'1'};
  for(const [key,value] of Object.entries(config)){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  const models:string[]=[],store=new MemoryStore();
  t.mock.method(globalThis,'fetch',async(_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));models.push(body.model);
    if(models.length===1&&status!==200)return new Response('{}',{status});
    return new Response(JSON.stringify({content:[{type:'text',text:'{"answer":"Ответ"}'}],stop_reason:'end_turn',usage:{input_tokens:1000,output_tokens:100}}));
  });
  const ask=(analysis:boolean)=>new GroupChat(store).generate('Пример',undefined,[],undefined,{chat:'123',analysis});
  return {models,store,ask};
}
test('per-request model selection uses persistent daily counts, no global switch or hidden retries',async t=>{
  const {models,store,ask}=setup(t);
  await ask(false);await ask(true);
  const next=await ask(true);
  assert.deepEqual(models,['claude-haiku-5-5','claude-sonnet-5-5','claude-haiku-5-5']);
  assert.equal((next.retrieval as any).modelReason,'daily_limit');
  assert.ok(Math.abs((await store.usage()).estimatedUsd-0.0033)<1e-10);
  assert.equal(usageEvent('anthropic','claude-sonnet-5-5',{input_tokens:1000,output_tokens:100,cache_read_input_tokens:1000,
    cache_creation_input_tokens:2000,cache_creation:{ephemeral_5m_input_tokens:1000,ephemeral_1h_input_tokens:1000}}).estimatedUsd,0.0096);
});
test('unavailable analysis model falls back once and preserves failed usage',async t=>{
  const {ask,models,store}=setup(t,429);
  const response=await ask(true);
  assert.deepEqual(models,['claude-sonnet-5-5','claude-haiku-5-5']);
  assert.equal((response.retrieval as any).modelReason,'provider_fallback');
  assert.equal((await store.usage()).unpricedCalls,1);
});
test('invalid API key does not trigger a second request',async t=>{
  const {ask,models}=setup(t,401);
  await assert.rejects(ask(true),/MODEL_HTTP_401/);assert.equal(models.length,1);
});
test('disabled analysis and very large context keep the base model',async t=>{
  const {ask,models}=setup(t);
  process.env.TELEGRAM_ANALYSIS_DAILY_LIMIT='0';await ask(true);
  process.env.TELEGRAM_ANALYSIS_DAILY_LIMIT='1';
  const chat=new GroupChat(new MemoryStore(),'banter',undefined,{async context(){return {people:[{name:'a'.repeat(49000),authorId:'1',aliases:[],messages:1}],cards:[]};}});
  const response=await chat.generate('Сравни',undefined,[],undefined,{chat:'123',analysis:true});
  assert.equal((response.retrieval as any).modelReason,'context_limit');
  assert.deepEqual(models,['claude-haiku-5-5','claude-haiku-5-5']);
});

test('concurrent analyses keep Sonnet in a single slot and preserve the daily limit',async t=>{
  const {models,store}=setup(t);
  const generator=new GroupChat(store);
  const run=()=>generator.generate('Сравни события',undefined,[],undefined,{chat:'123',analysis:true});
  const [first,second]=await Promise.all([run(),run()]);
  assert.equal((first.retrieval as any).model,'claude-sonnet-5-5');
  assert.equal((second.retrieval as any).modelReason,'analysis_busy');
  assert.equal((second.retrieval as any).model,'claude-haiku-5-5');
  assert.equal((await run().then(result=>result.retrieval) as any).modelReason,'daily_limit');
  assert.equal(models.filter(model=>model==='claude-sonnet-5-5').length,1);
});
