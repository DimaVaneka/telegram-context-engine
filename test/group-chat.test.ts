import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {GroupChat,type GroupModelAttempt} from '../src/group-chat.js';
import {MemoryStore} from '../src/store.js';
function configure(t:TestContext,run:(body:any)=>Response){
 const keys=['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'] as const,saved=keys.map(k=>[k,process.env[k]] as const);
 t.after(()=>{for(const[k,v]of saved){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
 process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
 return t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>run(JSON.parse(String(options?.body))));
}
function response(stop_reason:string,text:string,output_tokens:number){return new Response(JSON.stringify({stop_reason,content:[{type:'text',text}],usage:{input_tokens:100,output_tokens}}));}

test('truncated group JSON is regenerated once with a larger budget, metering both attempts',async t=>{
 const store=new MemoryStore(),attempts:GroupModelAttempt[]=[],bodies:any[]=[];
 const upstream=configure(t,body=>{bodies.push(body);return bodies.length===1?response('max_tokens','{"answer":"Обрыв',body.max_tokens):response('end_turn',JSON.stringify({answer:'Вася — будильник, который сам проспал свой выход.'}),70);});
 const result=await new GroupChat(store,'banter',event=>attempts.push(event)).generate('Пошути про всех участников',undefined,[],undefined,{chat:'123'});
 assert.equal(upstream.mock.callCount(),2);assert.ok(bodies[0].max_tokens>600);assert.ok(bodies[1].max_tokens>bodies[0].max_tokens);
 assert.deepEqual(bodies[0].messages,bodies[1].messages);assert.match(bodies[1].system,/компактный/);
 assert.equal(result.answer,'Вася — будильник, который сам проспал свой выход.');assert.equal(result.status,'conversation');
 const usage=await store.usage();assert.equal(usage.calls,2);assert.equal(usage.outputTokens,bodies[0].max_tokens+70);assert.deepEqual(result.usage,usage);
 assert.deepEqual(attempts.map(a=>a.stopReason),['max_tokens','end_turn']);assert.equal(attempts[1].attempt,2);
 assert.ok(!JSON.stringify(attempts).includes('Пошути'));assert.ok(!JSON.stringify(attempts).includes('Вася'));
});
test('repeated truncation has a strict retry limit and never accepts incomplete JSON',async t=>{
 const store=new MemoryStore(),upstream=configure(t,body=>response('max_tokens','{"answer":"Обрыв',body.max_tokens));
 await assert.rejects(new GroupChat(store).generate('Длинный список',undefined,[],undefined,{chat:'123'}),/MODEL_OUTPUT_LIMIT/);
 assert.equal(upstream.mock.callCount(),2);assert.equal((await store.usage()).calls,2);
});
test('provider refusals are returned honestly without regeneration or JSON parsing failure',async t=>{
 const store=new MemoryStore(),upstream=configure(t,()=>response('refusal','С этим запросом я не помогу.',15));
 const result=await new GroupChat(store).generate('Запрос',undefined,[],undefined,{chat:'123'});
 assert.equal(result.status,'refused');assert.equal(result.answer,'С этим запросом я не помогу.');assert.equal(upstream.mock.callCount(),1);assert.equal((await store.usage()).calls,1);
});
test('an incomplete stop reason stays distinct from a refusal and does not trigger a retry',async t=>{
 const store=new MemoryStore(),upstream=configure(t,()=>response('pause_turn','',0));
 await assert.rejects(new GroupChat(store).generate('Запрос',undefined,[],undefined,{chat:'123'}),/MODEL_INCOMPLETE_RESPONSE/);assert.equal(upstream.mock.callCount(),1);
});
test('malformed completed output is not presented as a valid group answer',async t=>{
 const store=new MemoryStore(),upstream=configure(t,()=>response('end_turn','{"answer":',20));
 await assert.rejects(new GroupChat(store).generate('Запрос',undefined,[],undefined,{chat:'123'}),/MODEL_INVALID_RESPONSE/);assert.equal(upstream.mock.callCount(),1);
});

test('conversation context carries recent bot replies and rotates previously supplied lore cards',async t=>{
 const store=new MemoryStore();await store.enqueue([
  {title:'Bot reply',text:'Пиво и шашлык опять в каждом ответе.',metadata:{chat:'one',messageId:'1',authorId:'user999',date:'2026-01-01'}},
  {title:'Other bot',text:'Чужой ответ не относится к этой группе.',metadata:{chat:'private',messageId:'2',authorId:'user999',date:'2026-01-01'}},
 ]);await store.work();
 const memory={async context(chat:string,_query:string,_sources?:string[],recent?:string[]){assert.equal(chat,'one');assert.deepEqual(recent,['previous-card']);return {people:[],cards:[{id:'next-card',kind:'meme' as const,title:'Другая история',summary:'Другая история компании',subjects:[],evidence:[],manual:false}]};}};
 configure(t,body=>{const input=JSON.parse(body.messages[0].content);assert.deepEqual(input.recentBotReplies,['Пиво и шашлык опять в каждом ответе.']);return response('end_turn',JSON.stringify({answer:'Новая короткая реплика.'}),20);});
 const result=await new GroupChat(store,'banter',undefined,memory).generate('Пошути',undefined,[{question:'Раньше',answer:'Старая шутка',memoryCardIds:['previous-card']}],undefined,{chat:'one',botAuthorId:'user999'});
 assert.deepEqual((result.retrieval as {memoryCardIds:string[]}).memoryCardIds,['next-card']);
});

test('a short joke repeating a recent punchline is revised once and both attempts are metered',async t=>{
 const store=new MemoryStore();let calls=0;
 configure(t,body=>{calls++;if(calls===1)return response('end_turn',JSON.stringify({answer:'Пашины пять минут стали отдельным часовым поясом.'}),20);assert.match(body.system,/повторила недавнюю шутку/);return response('end_turn',JSON.stringify({answer:'Паша приходит к финишу, когда стадион уже снесли.'}),20);});
 const result=await new GroupChat(store).generate('Подколи Пашу новой шуткой',undefined,[{question:'Раньше',answer:'Пашины пять минут — отдельный часовой пояс.'}],undefined,{chat:'one'});
 assert.match(result.answer,/стадион/);assert.equal(calls,2);assert.equal((await store.usage()).calls,2);
});

test('excluded topics are omitted from retrieval and lore, while the actual request stays intact',async t=>{
 const store=new MemoryStore();await store.enqueue([{title:'Old',text:'Владос обещал купить пиво и шашлык',metadata:{chat:'one',messageId:'old'}}]);await store.work();
 const originalSearch=store.search.bind(store);store.search=async(query,...args)=>{assert.ok(!/пив|шашлык/i.test(query));return originalSearch('Владос',...args);};
 const memory={async context(){return {people:[],cards:[{id:'food',kind:'meme' as const,title:'Шашлык',summary:'Владос покупает пиво',subjects:[],evidence:[],manual:false}]};}};
 let calls=0;configure(t,body=>{const input=JSON.parse(body.messages[0].content);assert.match(input.question,/без пива/);assert.deepEqual(input.excludedTopics,['пива','шашлыка']);assert.equal(input.lore.length,0);assert.equal(input.companyMemory.cards.length,0);calls++;return response('end_turn',JSON.stringify({answer:calls===1?'Владос купил пиво.':'У Владоса даже будильник просит ещё пять минут.'}),20);});
 const result=await new GroupChat(store,'banter',undefined,memory).generate('Подколи Владоса без пива и шашлыка.',undefined,[],undefined,{chat:'one'});assert.match(result.answer,/будильник/);assert.equal(calls,2);
});
