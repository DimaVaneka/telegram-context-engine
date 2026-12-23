import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MemoryConversations,ConversationError,conversationContext,type ChatResponse} from '../src/conversations.js';

const result=(answer='Ответ'):ChatResponse=>({answer,citations:[],sources:[],status:'conversation'});
test('conversation history retains recently supplied memory IDs for subsequent retrieval',async()=>{
 const chats=new MemoryConversations(),chat=await chats.create(),id=randomUUID();await chats.begin(chat.id,id,'Пошути');await chats.complete(chat.id,id,{...result(),retrieval:{memoryCardIds:['card-a','card-b']}});
 assert.deepEqual((await chats.history(chat.id,'next'))[0].memoryCardIds,['card-a','card-b']);
});

test('expired pending turns are fenced; paging, old-message recall and context bounds work',async()=>{
  let now=Date.now();const chats=new MemoryConversations(()=>now++),chat=await chats.create(),other=await chats.create();
  const stale=randomUUID();await chats.begin(chat.id,stale,'Старый запрос');now+=120001;
  assert.equal((await chats.page(chat.id)).turns[0].status,'failed');await assert.rejects(chats.complete(chat.id,stale,result()),(e:any)=>e instanceof ConversationError&&e.code==='TURN_EXPIRED');
  for(let i=0;i<55;i++){const id=randomUUID();await chats.begin(chat.id,id,i===0?'Моё кодовое слово: черника':'Вопрос '+i);await chats.complete(chat.id,id,result('Ответ '+i));}
  const secret=randomUUID();await chats.begin(other.id,secret,'чужая черника');await chats.complete(other.id,secret,result());
  const latest=await chats.page(chat.id);assert.equal(latest.turns.length,50);assert.equal(latest.hasMore,true);
  const older=await chats.page(chat.id,latest.nextBefore!);assert.equal(older.turns.length,6);assert.equal(older.hasMore,false);assert.equal(new Set([...older.turns,...latest.turns].map(t=>t.id)).size,56);
  await assert.rejects(chats.page(chat.id,secret),/TURN_NOT_FOUND/);
  const recalled=await chats.recall(chat.id,'черника');assert.equal(recalled.length,1);assert.match(recalled[0].question,/Моё кодовое слово/);
  assert.ok(!(await chats.history(chat.id,randomUUID())).some(t=>t.question.includes('черника')));
  const bounded=conversationContext(latest.turns.map(t=>({...t,question:'x'.repeat(2000),response:result('y'.repeat(15000))})));
  assert.ok(bounded.reduce((n,t)=>n+t.question.length+t.answer.length,0)<=24000);
});
