import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {PostgresConversations} from '../src/conversations.js';

test('PostgreSQL chat history survives connections restarting, paginates, recalls, and fences duplicate/expired turns',{skip:!process.env.CHAT_TEST_DATABASE_URL},async()=>{
  const schema='test_chat_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:process.env.CHAT_TEST_DATABASE_URL});await admin.connect();
  const url=new URL(process.env.CHAT_TEST_DATABASE_URL!);url.searchParams.set('options','-csearch_path='+schema);
  let chats=new PostgresConversations(url.href);
  const response={answer:'Тебя зовут Дима.',citations:[],sources:[],status:'conversation'};
  try{
    await admin.query('CREATE SCHEMA '+schema);await chats.init();const chat=await chats.create(),other=await chats.create(),first=randomUUID();
    const begun=await chats.begin(chat.id,first,'Меня зовут Дима');assert.equal(begun.created,true);
    const concurrent=new PostgresConversations(url.href);try{assert.equal((await concurrent.begin(chat.id,first,'Меня зовут Дима')).created,false);await assert.rejects(concurrent.begin(chat.id,randomUUID(),'Второй'),/CHAT_BUSY/);}finally{await concurrent.close();}
    await chats.complete(chat.id,first,response);await chats.close();chats=new PostgresConversations(url.href);await chats.init();
    assert.equal((await chats.page(chat.id)).turns[0].response?.answer,response.answer);assert.equal((await chats.history(chat.id,randomUUID()))[0].question,'Меня зовут Дима');
    assert.equal((await chats.page(other.id)).turns.length,0);assert.equal((await chats.begin(chat.id,first,'Меня зовут Дима')).created,false);
    await assert.rejects(chats.begin(other.id,first,'Меня зовут Дима'),/REQUEST_MISMATCH/);
    for(let i=0;i<52;i++){const id=randomUUID();await chats.begin(chat.id,id,'Вопрос '+i);await chats.complete(chat.id,id,{...response,answer:'Ответ '+i});}
    const recent=await chats.page(chat.id);assert.equal(recent.turns.length,50);assert.equal(recent.hasMore,true);const older=await chats.page(chat.id,recent.nextBefore!);assert.equal(older.turns.length,3);assert.equal(older.turns[0].id,first);
    const found=await chats.recall(chat.id,'Дима');assert.equal(found.length,1);assert.equal(found[0].id,first);assert.deepEqual(await chats.recall(other.id,'Дима'),[]);
    const stale=randomUUID();await chats.begin(chat.id,stale,'Прервали');await admin.query(`UPDATE ${schema}.conversation_turns SET lease_until=now()-interval '1 second' WHERE id=$1`,[stale]);
    assert.equal((await chats.page(chat.id)).turns.at(-1)?.status,'failed');await assert.rejects(chats.complete(chat.id,stale,response),/TURN_EXPIRED/);
    const next=randomUUID();await chats.begin(chat.id,next,'Продолжаем');await chats.complete(chat.id,next,response);
    const loaded=(await chats.page(chat.id)).turns;assert.equal(loaded.find(t=>t.id===stale)?.status,'failed');assert.equal(loaded.at(-1)?.id,next);
  }finally{await chats.close();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
