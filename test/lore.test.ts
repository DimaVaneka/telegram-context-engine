import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {validateLoreCards,extractLore} from '../src/lore-extractor.js';
import {loreCommand} from '../src/lore-commands.js';
import {GroupChat} from '../src/group-chat.js';
import {MemoryStore} from '../src/store.js';
import type {LoreBatch,LorePerson} from '../src/lore.js';
const people:LorePerson[]=[{authorId:'user1',name:'Вася',aliases:['Вася','Будильник'],messages:10}];
const batch:LoreBatch={chat:'one',token:'batch',sources:[{seq:'1',id:'a'.repeat(64),content:'Мы прозвали Васю Будильником: он опять опоздал.',metadata:{chat:'one',messageId:'1',author:'Дима',date:'2020-01-01'}}]};
const card={kind:'person',title:'Прозвище Будильник',summary:'В группе Васю прозвали Будильником из-за опозданий.',subjects:[0],evidence:[{ref:0,quote:'прозвали Васю Будильником'}]};
test('lore extraction requires exact source quotes, known subjects and the same group',()=>{
 const good=validateLoreCards({cards:[card]},batch,people);assert.equal(good.length,1);assert.equal(good[0].subjects[0],'user1');assert.equal(good[0].evidence[0].sourceId,batch.sources[0].id);
 assert.equal(validateLoreCards({cards:[{...card,evidence:[{ref:0,quote:'выдуманная цитата'}]}]},batch,people).length,0);
 assert.equal(validateLoreCards({cards:[{...card,subjects:[99]}]},batch,people).length,0);
 assert.equal(validateLoreCards({cards:[{...card,evidence:[{ref:99,quote:'прозвали Васю Будильником'}]}]},batch,people).length,0);
 assert.equal(validateLoreCards({cards:[card]},{...batch,chat:'other'},people).length,0);
});
test('memory commands are explicitly addressed and natural corrections require a bot-directed question',()=>{
 const bot={id:999,username:'TestBot'},m={message_id:1,date:1,chat:{id:-100123,type:'supergroup'},from:{id:7},text:'/remember@TestBot Вася — Будильник'};
 assert.deepEqual(loreCommand(m,bot),{action:'remember',text:'Вася — Будильник'});
 assert.equal(loreCommand({...m,text:'/remember@OtherBot факт'},bot),undefined);
 assert.equal(loreCommand({...m,text:'запомни: факт'},bot),undefined);
 assert.deepEqual(loreCommand({...m,text:'@TestBot, запомни: факт'},bot,', запомни: факт'),{action:'remember',text:'факт'});
});
test('group responses receive durable people and manual corrections as context without exposing internal memory as sources',async t=>{
 const saved=[process.env.ANTHROPIC_API_KEY,process.env.ANTHROPIC_MODEL];process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
 t.after(()=>{for(const[i,k]of ['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'].entries()){if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];}});
 t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>{const body=JSON.parse(String(options?.body)),input=JSON.parse(body.messages[0].content);
 assert.equal(input.companyMemory.people[0].aliases[1],'Будильник');assert.equal(input.companyMemory.cards[0].manual,true);assert.match(body.system,/поправки администратора/);
 return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({answer:'Будильник снова проспал свой выход.'})}],usage:{input_tokens:100,output_tokens:20}}));});
 const memory={async context(chat:string){assert.equal(chat,'one');return {people,cards:[{...validateLoreCards({cards:[card]},batch,people)[0],id:'card',manual:true}]};}};
 const result=await new GroupChat(new MemoryStore(),'banter',undefined,memory).generate('Подколи Васю',undefined,[],undefined,{chat:'one'});
 assert.match(result.answer,/Будильник/);assert.deepEqual(result.citations,[]);
});

test('lore extraction sends provider-compatible JSON schema while enforcing local bounds',async t=>{
 const saved=[process.env.ANTHROPIC_API_KEY,process.env.ANTHROPIC_MODEL];process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
 t.after(()=>{for(const[i,k]of ['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'].entries()){if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];}});
 t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>{const body=JSON.parse(String(options?.body)),schema=JSON.stringify(body.output_config.format.schema);assert.ok(!schema.includes('maxItems'));assert.ok(!schema.includes('minItems'));assert.ok(!schema.includes('minimum'));
 return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({cards:[card]})}],usage:{input_tokens:100,output_tokens:100}}));});
 const result=await extractLore(batch,people,new MemoryStore());assert.equal(result.length,1);
 assert.equal(validateLoreCards({cards:[{...card,summary:'x'.repeat(1000)}]},batch,people).length,0);
});
