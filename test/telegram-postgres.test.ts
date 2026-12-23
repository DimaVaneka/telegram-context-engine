import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {PostgresConversations} from '../src/conversations.js';
import {PostgresTelegramState} from '../src/telegram-state.js';
import {PostgresStore} from '../src/store.js';
import {usageEvent} from '../src/usage.js';
import {scopedStore} from '../src/scoped-store.js';

test('Telegram offsets, conversations, single-poller lock and delivery fences survive PostgreSQL reconnection',{skip:!process.env.CHAT_TEST_DATABASE_URL},async()=>{
 const schema='test_telegram_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:process.env.CHAT_TEST_DATABASE_URL});await admin.connect();
 const url=new URL(process.env.CHAT_TEST_DATABASE_URL!);url.searchParams.set('options','-csearch_path='+schema+',public');
 const conversations=new PostgresConversations(url.href),store=new PostgresStore(url.href);let state=new PostgresTelegramState(url.href);
 try{
  await admin.query('CREATE SCHEMA '+schema);await conversations.init();await store.init();await state.init();await state.acquire('bot-test',()=>{});
  const competing=new PostgresTelegramState(url.href);try{await assert.rejects(competing.acquire('bot-test',()=>{}),/TELEGRAM_ALREADY_RUNNING/);}finally{await competing.close();}
  const chat=await state.dialog('bot-test','-100123','0','7',()=>conversations.create());assert.equal((await conversations.page(chat)).chat.id,chat);
  await state.checkpoint('bot-test',41);await state.checkpoint('bot-test',20);assert.equal(await state.offset('bot-test'),41);
  await state.setVoiceMode('bot-test','-100123','0','7','on');await state.saveTranscript('bot-test','-100123','39','Расшифрованное голосовое');
  await state.prepare('bot-test',41,'Мем',undefined,Buffer.from('jpeg-test'));
  await state.prepare('bot-test',40,'Исходный ответ',Buffer.from('OggS-test'));await state.prepare('bot-test',40,'Новый ответ');assert.equal((await state.delivery('bot-test',40))?.text,'Исходный ответ');
  assert.equal(await state.claim('bot-test',40),true);assert.equal(await state.claim('bot-test',40),false);await state.close();state=new PostgresTelegramState(url.href);await state.acquire('bot-test',()=>{});
  assert.equal(await state.offset('bot-test'),41);assert.equal(await state.dialog('bot-test','-100123','0','7',()=>conversations.create()),chat);
  assert.equal(await state.voiceMode('bot-test','-100123','0','7'),'on');assert.equal(await state.voiceMode('bot-test','-100123','0','8'),'auto');assert.equal(await state.transcript('bot-test','-100123','39'),'Расшифрованное голосовое');assert.equal(await state.transcript('bot-test','-100456','39'),undefined);
  assert.equal(Buffer.from((await state.delivery('bot-test',40))!.voice!).toString(),'OggS-test');
  assert.equal(Buffer.from((await state.delivery('bot-test',41))!.photo!).toString(),'jpeg-test');await state.sent('bot-test',41);assert.equal((await state.delivery('bot-test',41))!.photo,null);
  assert.equal((await state.delivery('bot-test',40))?.status,'sending');assert.equal(await state.claim('bot-test',40),false);
  await state.retry('bot-test',40);assert.equal(await state.claim('bot-test',40),true);await state.sent('bot-test',40);assert.equal((await state.delivery('bot-test',40))?.status,'sent');
  const other=await state.dialog('bot-test','-100456','0','7',()=>conversations.create());assert.notEqual(chat,other);
  await store.enqueue([
    {title:'Group',text:'Docker обсуждают здесь.',metadata:{chat:'123',messageId:'1',author:'Никита'},source:{authorId:'user1'}},
    {title:'Private',text:'Docker личная тайна.',metadata:{chat:'private',messageId:'2',author:'Никита'},source:{authorId:'user2'}},
  ]);await store.work();const scoped=scopedStore(store,'123');const authors=await scoped.authors('Никита',13);assert.equal(authors.length,1);assert.equal(authors[0].authorId,'user1');
  const results=await scoped.search('Docker',5,{chat:'private'});assert.equal(results.length,1);assert.equal(results[0].metadata.chat,'123');assert.equal((await scoped.recent('private',10)).length,1);assert.equal((await scoped.recent('private',10))[0].metadata.chat,'123');
  await store.enqueue([
    {title:'Reply',text:'А какой Docker?',metadata:{chat:'123',messageId:'3',replyTo:'1'}},
    {title:'Reply two',text:'Про это и говорю',metadata:{chat:'123',messageId:'4',replyTo:'3',threadId:'7'}},
    {title:'Cycle',text:'Циклическая связь',metadata:{chat:'cycle',messageId:'1',replyTo:'1'}},
  ]);await store.work();assert.deepEqual((await scoped.recent('private',10,'7')).map(c=>c.metadata.messageId),['4']);
  assert.equal((await scoped.recent('private',10,'0')).length,2);
  const thread=await scoped.thread('private','3',12);assert.equal(thread.length,3);assert.equal(thread[0].metadata.messageId,'3');assert.ok(thread.every(c=>c.metadata.chat==='123'));assert.ok(thread.some(c=>c.metadata.messageId==='1'));assert.equal((await store.thread('cycle','1',12)).length,1);
  const base={chat:'123',telegramChatId:'-100123',threadId:'7',author:'Лев',date:'2026-01-02T00:00:00.000Z'};
  await store.enqueue(['x'.repeat(2100),'текст','/stats','Ответ бота','другая тема'].map((text,i)=>({
    title:'Чат',text,metadata:{...base,messageId:String(10+i),threadId:i===4?'9':'7',author:i===0?'Лёва':'Лев'},
    source:{authorId:i===3?'user999':'user1'}
  })));await store.work();
  const rows=await scoped.activity({...base,chat:'private',before:20,botAuthorId:'user999',start:'2026-01-01',end:'2026-01-03'});
  assert.deepEqual(rows,[{name:'Лев',messages:2}]);
  await store.recordUsage(usageEvent('anthropic','claude-sonnet-5-5',{input_tokens:1,output_tokens:1}));
  assert.equal(await store.modelCallsSince('claude-sonnet-5-5','2000-01-01'),1);

  const sample={group:'-100123',thread:'7',user:'7',version:'decisions-v3',model:'claude-haiku-5-5',
    latencyMs:1800,estimatedUsd:0.0003};
  const target={bot:'bot-test',update:52,group:sample.group,user:sample.user,message:191};
  const since=new Date('2000-01-01');
  await state.prepare(target.bot,target.update,'Учебный итог',undefined,undefined,sample);
  assert.equal((await state.delivery(target.bot,target.update))?.rateable,true);
  assert.equal(await state.rateSummary(target,'ok',53),false);
  assert.equal((await state.summaryStats(target.bot,sample.group,sample.thread,since)).delivered,0);
  assert.equal(await state.claim(target.bot,target.update),true);
  await state.sent(target.bot,target.update,target.message);
  assert.equal(await state.rateSummary({...target,group:'-100456'},'ok',53),false);
  assert.equal(await state.rateSummary({...target,message:192},'ok',53),false);
  assert.equal(await state.rateSummary({...target,user:'8'},'ok',53),false);
  assert.equal(await state.rateSummary(target,'ok',53),true);
  await state.close();state=new PostgresTelegramState(url.href);
  assert.equal(await state.canRateSummary(target),true);
  assert.equal(await state.rateSummary(target,'time',54),true);
  assert.equal(await state.rateSummary(target,'ok',53),false);
  assert.deepEqual(await state.summaryStats(target.bot,sample.group,sample.thread,since),{
    delivered:1,votes:{time:1},p50Ms:1800,estimatedUsd:0.0003,unpriced:0
  });
  assert.equal((await state.summaryStats(target.bot,sample.group,'8',since)).delivered,0);
 }finally{await state.close();await conversations.close();await store.close();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
