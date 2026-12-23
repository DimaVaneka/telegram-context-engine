import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {LoreMemory,loreKey,type LoreCandidate} from '../src/lore.js';
import {PostgresStore} from '../src/store.js';
import {handleLoreCommand} from '../src/lore-commands.js';
import type {TelegramTransport} from '../src/telegram.js';
test('durable lore isolates groups, resumes batches, preserves corrections and tombstones across restarts',{skip:!process.env.CHAT_TEST_DATABASE_URL},async()=>{
 const schema='test_lore_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:process.env.CHAT_TEST_DATABASE_URL});await admin.connect();
 const url=new URL(process.env.CHAT_TEST_DATABASE_URL!);url.searchParams.set('options','-csearch_path='+schema+',public');const store=new PostgresStore(url.href);let memory=new LoreMemory(url.href);
 try{await admin.query('CREATE SCHEMA '+schema);await store.init();await memory.init();await store.enqueue([
  {title:'Group',text:'Мы прозвали Васю Будильником.',metadata:{chat:'one',author:'Вася',messageId:'1',date:'2020-01-01'},source:{authorId:'user1'}},
  {title:'Group',text:'Опять проспал встречу.',metadata:{chat:'one',author:'Будильник',messageId:'2',date:'2021-01-01'},source:{authorId:'user1'}},
  {title:'Group',text:'/joke вопрос боту',metadata:{chat:'one',author:'Вася',messageId:'3',date:'2021-01-02'},source:{authorId:'user1'}},
  {title:'Group',text:'Ответ бота не должен стать доказательством.',metadata:{chat:'one',author:'Bot',messageId:'4',date:'2021-01-03'},source:{authorId:'user999'}},
  {title:'Private',text:'Чужой секрет.',metadata:{chat:'private',author:'Вася',messageId:'1',date:'2021-01-01'},source:{authorId:'user2'}},
 ]);await store.work();await memory.sync('one','999');const people=await memory.people('one');assert.equal(people.length,1);assert.deepEqual(new Set(people[0].aliases),new Set(['Вася','Будильник']));assert.equal((await memory.status('one')).total,2);
 const a=await memory.claim('one',1),b=await memory.claim('one',1);assert.ok(a&&b);assert.notEqual(a.sources[0].id,b.sources[0].id);assert.equal(await memory.claim('one'),undefined);
 const source=a.sources[0],candidate:LoreCandidate={kind:'person',title:'Прозвище',summary:'Вася — Будильник.',subjects:['user1'],evidence:[{sourceId:source.id,messageId:'1',author:'Вася',date:'2020-01-01',quote:source.content}]};
 const newer={...candidate,summary:'Поздняя история.',evidence:[{sourceId:b.sources[0].id,messageId:'2',author:'Будильник',date:'2021-01-01',quote:b.sources[0].content}]};
 await memory.finish(a,[candidate]);await memory.finish(b,[newer]);
 await admin.query(`UPDATE ${schema}.lore_queue SET status='pending',attempts=0 WHERE chunk_id=$1`,[source.id]);const older=await memory.claim('one');assert.ok(older);await memory.finish(older,[candidate]);assert.equal((await memory.context('one','Вася')).cards[0].summary,'Поздняя история.');const context=await memory.context('one','Вася');assert.equal(context.cards.length,1);assert.deepEqual((await memory.context('private','Вася')).cards,[]);
 const manualDoc={title:'Group',text:'/remember Правильно: это дружеское прозвище.',metadata:{chat:'one',author:'Дима',messageId:'5',date:'2026-01-01'},source:{authorId:'user3'}};
 await store.enqueue([manualDoc]);await store.work();const proof=(await store.search('Правильно',1,{chat:'one'}))[0];const corrected=await memory.remember('one','Правильно: это дружеское прозвище.',{...proof,seq:'0'},context.cards[0].id);
 assert.equal(corrected.manual,true);await memory.close();memory=new LoreMemory(url.href);assert.match((await memory.context('one','Вася')).cards[0].summary,/Правильно/);
 // Reprocessing an old source cannot overwrite a manual correction or resurrect a forgotten card.
 await admin.query(`UPDATE ${schema}.lore_queue SET status='pending',attempts=0 WHERE chunk_id=$1`,[source.id]);const again=await memory.claim('one');assert.ok(again);await memory.finish(again,[candidate]);assert.match((await memory.context('one','Вася')).cards[0].summary,/Правильно/);
 assert.equal(await memory.forget('private',corrected.id),false);assert.equal(await memory.forget('one',corrected.id.slice(0,8)),true);assert.equal(await memory.forget('one',corrected.id.slice(0,8)),true);
 await admin.query(`UPDATE ${schema}.lore_queue SET status='pending',attempts=0 WHERE chunk_id=$1`,[source.id]);const repeat=await memory.claim('one');assert.ok(repeat);await memory.finish(repeat,[candidate]);assert.equal((await memory.context('one','Вася')).cards.length,0);
 // Cross-group evidence is rejected, and an expired worker cannot commit.
 await admin.query(`UPDATE ${schema}.lore_queue SET status='pending',attempts=0 WHERE chunk_id=$1`,[source.id]);const lease=await memory.claim('one');assert.ok(lease);await admin.query(`UPDATE ${schema}.lore_queue SET lease_until=now()-interval '1 second' WHERE token=$1`,[lease.token]);await assert.rejects(memory.finish(lease,[candidate]),/LORE_LEASE_EXPIRED/);
 const reclaimed=await memory.claim('one');assert.ok(reclaimed);assert.notEqual(reclaimed.token,lease.token);await assert.rejects(memory.finish(reclaimed,[{...candidate,evidence:[{...candidate.evidence[0],sourceId:'f'.repeat(64)}]}]),/LORE_INVALID_EVIDENCE/);await memory.finish(reclaimed,[]);
 // A non-admin cannot create a durable note even if they can address the bot.
 const api:TelegramTransport={async call<T>(){return {status:'member'} as T;}};
 const reply=await handleLoreCommand({memory,store,api,bot:{id:999,username:'Bot'},message:{message_id:10,date:1,chat:{id:-100123,type:'supergroup'},from:{id:1}},chat:'one'},{action:'remember',text:'Подмена'});assert.match(reply,/администратор/);
 const ownerApi:TelegramTransport={async call<T>(){return {status:'creator'} as T;}};
 const options={memory,store,api:ownerApi,bot:{id:999,username:'Bot'},message:{message_id:5,date:1,chat:{id:-100123,type:'supergroup'},from:{id:3}},chat:'one',doc:manualDoc};
 const saved=await handleLoreCommand(options,{action:'remember',text:'Правильно: это дружеское прозвище.'});assert.match(saved,/Запомнил/);const count=(await memory.status('one')).cards;
 await handleLoreCommand(options,{action:'remember',text:'Правильно: это дружеское прозвище.'});assert.equal((await memory.status('one')).cards,count);
 const note=(await memory.context('one','Правильно')).cards.find(c=>c.kind==='note')!;assert.ok(note);assert.match(await handleLoreCommand(options,{action:'forget',text:note.id.slice(0,8)}),/Убрал/);
 // Equally relevant cards already supplied to the model yield to unseen cards.
 for(let i=0;i<12;i++)await admin.query(`INSERT INTO ${schema}.lore_cards(id,chat,key,kind,title,summary,subjects,evidence) VALUES($1,'one',$2,'event',$3,'История компании',ARRAY['user1'],$4::jsonb)`,[randomUUID(),'rotation-'+i,'История '+i,JSON.stringify(candidate.evidence)]);
 const first=await memory.context('one',''),recentIds=first.cards.map(c=>c.id),second=await memory.context('one','',[],recentIds);
 assert.equal(first.cards.length,10);assert.ok(!recentIds.includes(second.cards[0].id));assert.ok(!recentIds.includes(second.people.find(p=>p.authorId==='user1')!.facts![0].id!));
 }finally{await memory.close();await store.close();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
