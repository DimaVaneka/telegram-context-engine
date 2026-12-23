import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.js';
import {MemoryConversations} from '../src/conversations.js';
import {groupHistoryDocuments} from '../src/group-import.js';
import {GroupChat} from '../src/group-chat.js';
import {scopedStore} from '../src/scoped-store.js';
import {MemoryTelegramState} from '../src/telegram-state.js';
import {nextDigestAt} from '../src/reminders.js';
import {TelegramApi,TelegramError,TelegramNetworkError,TelegramGroupBot,telegramDocument,telegramQuestion,telegramSourceChat,telegramAnswer,telegramUpdateSchema,type TelegramUpdate,type TelegramTransport} from '../src/telegram.js';
const identity={id:999,username:'KnowledgeTestBot'};

test('weekly digest starts on the nearest future weekday at Minsk time',()=>{
 assert.equal(nextDigestAt('понедельник 17:30',Date.parse('2026-12-21T14:29:00Z'))?.toISOString(),'2026-12-21T14:30:00.000Z');
 assert.equal(nextDigestAt('понедельник   17:30',Date.parse('2026-12-21T14:30:00Z'))?.toISOString(),'2026-12-28T14:30:00.000Z');
 assert.equal(nextDigestAt('в пятницу в 9:05',Date.parse('2026-12-21T14:30:01Z'))?.toISOString(),'2026-12-25T06:05:00.000Z');
 for(const args of ['','понедельник','сегодня 17:30','понедельник 24:00','понедельник 17:60']){
   assert.equal(nextDigestAt(args,Date.now()),undefined);
 }
});

test('explicit digest command saves one draft and bypasses the model and its cooldown',async t=>{
 const f=fixture(),model=configure(t,()=>{throw new Error('Digest scheduling must stay local');});
 const now=Date.parse('2026-12-21T14:30:01Z');
 const drafts:{kind:string;due:Date}[]=[];
 const bot=new TelegramGroupBot({...f.options,now:()=>now,
   generation:{async generate(){return {answer:'Ответ из разговора',citations:[],sources:[]};}},
   reminders:{async draft(owner,_update,draft){
     drafts.push(draft);
     return {id:'1234567890',group_id:owner.group,thread_id:owner.thread,kind:draft.kind,body:draft.body,
       due_at:draft.due,available_at:draft.due,attempts:0,status:'draft'};
   },async command(){throw new Error('Unexpected reminder action');}}
 });
 const question=update(80,'/ask Привет');
 await f.store.enqueue([telegramDocument(question.message!)!]);await f.store.work();await bot.process(question);
 await bot.process(update(81,'/digest@OtherBot понедельник 17:30'));
 await bot.process(update(82,'/digest понедельник 24:00'));
 const digest=update(83,'/digest@KnowledgeTestBot  понедельник 17:30');
 await bot.process(digest);await bot.process(digest);
 assert.equal(drafts.length,1);
 assert.equal(drafts[0].kind,'digest');
 const answers=f.sent.filter(e=>e.method==='sendMessage').map(e=>e.body.text);
 assert.equal(answers.length,3);
 assert.match(answers[1],/Укажи день недели/);
 assert.match(answers[2],/2026-12-28 17:30 \(Минск\)/);
 assert.match(answers[2],/\/confirm 1234567890/);
 assert.equal(model.mock.callCount(),0);
});
function update(id:number,text:string,chatId=-100123):TelegramUpdate{return {update_id:id,message:{message_id:id,date:1796394000,chat:{id:chatId,type:'supergroup',title:'Учебная группа'},from:{id:7,first_name:'Дима'},text}};}
function configure(t:TestContext,run:(body:any)=>Response){const keys=['LLM_PROVIDER','ANTHROPIC_API_KEY','ANTHROPIC_MODEL'] as const,saved=keys.map(k=>[k,process.env[k]] as const);
 t.after(()=>{for(const[k,v]of saved){if(v===undefined)delete process.env[k];else process.env[k]=v;}});process.env.LLM_PROVIDER='anthropic';process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
 return t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>run(JSON.parse(String(options?.body))));}
function final(answer:string,status='conversation',citations:string[]=[]){return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({answer,status,citations})}],usage:{input_tokens:100,output_tokens:20}}));}
function fixture(){const store=new MemoryStore(),conversations=new MemoryConversations(),state=new MemoryTelegramState(),sent:{method:string;body:any}[]=[];
 const api:TelegramTransport={async call<T>(method:string,body?:Record<string,unknown>){sent.push({method,body});return {message_id:123} as T;}};
 const options={identity,groups:new Set(['-100123']),humor:'light' as const,store,conversations,state,generation:new GroupChat(store),api};
 return {options,store,conversations,state,sent,bot:new TelegramGroupBot(options)};}

test('Telegram group IDs and message identities match JSON exports; forwarding is preserved',()=>{
 assert.equal(telegramSourceChat(-1009876543210,'supergroup'),'9876543210');assert.equal(telegramSourceChat(-123,'group'),'123');
 const m=update(1,'Привет').message!;m.forward_origin={type:'hidden_user',sender_user_name:'Автор пересылки'};const d=telegramDocument(m)!;
 assert.equal(d.metadata.chat,'123');assert.equal(d.metadata.telegramChatId,'-100123');assert.equal(d.source?.authorId,'user7');assert.equal(d.source?.forwardedFrom,'Автор пересылки');
 assert.equal(telegramDocument({...m,from:{id:999,is_bot:true}}),undefined);
});
test('only addressed questions, explicit commands and replies to this bot trigger an answer',()=>{
 assert.equal(telegramQuestion(update(1,'Обычное обсуждение').message!,identity),undefined);
 assert.equal(telegramQuestion(update(1,'/ask@OtherBot секрет').message!,identity),undefined);
 assert.equal(telegramQuestion(update(1,'@KnowledgeTestBot что думаешь?').message!,identity)?.question,'что думаешь?');
 assert.equal(telegramQuestion(update(1,'/joke').message!,identity)?.joke,true);
 assert.equal(telegramQuestion({...update(1,'Подробности?').message!,reply_to_message:{message_id:2,from:{id:999}}},identity)?.question,'Подробности?');
 assert.equal(telegramUpdateSchema.safeParse({update_id:1,message:{text:'invalid'}}).success,false);
});
test('ordinary group messages are indexed without model calls; other groups, DMs and bots are ignored',async t=>{
 const f=fixture(),model=configure(t,()=>{throw new Error('Model must not be called');});await f.bot.process(update(1,'В команде используем Docker'));await f.store.work();
 assert.equal((await f.store.search('Docker',5,{chat:'123'})).length,1);assert.equal(model.mock.callCount(),0);assert.equal(f.sent.length,0);
 await f.bot.process(update(2,'Чужой секрет',-100456));const dm=update(3,'Приватное');dm.message!.chat.type='private';await f.bot.process(dm);
 const robot=update(4,'Бот-ответ');robot.message!.from!.is_bot=true;await f.bot.process(robot);await f.store.work();assert.equal((await f.store.stats()).messages,1);
});
test('group-scoped searches, author resolution, source reads and threads never expose another archive',async()=>{
 const store=new MemoryStore();await store.enqueue([
 {title:'Group',text:'Docker обсуждают здесь',metadata:{chat:'123',messageId:'1',author:'Никита'},source:{authorId:'user1'}},
 {title:'Secret',text:'Docker личная тайна',metadata:{chat:'private',messageId:'2',author:'Никита'},source:{authorId:'user2'}},
 ]);await store.work();const privateSource=(await store.search('тайна',1))[0],scoped=scopedStore(store,'123');
 const sources=await scoped.search('Docker',5,{chat:'private'});assert.equal(sources.length,1);assert.equal(sources[0].metadata.chat,'123');
 assert.equal((await scoped.authors('Никита',13))[0].authorId,'user1');assert.equal((await scoped.authors('Никита',13)).length,1);
 assert.equal(await scoped.fetch(privateSource.id),undefined);assert.deepEqual(await scoped.related(privateSource.id,6),[]);
});
test('group answers preserve conversation context per person/thread, apply humor and avoid repeated billing/delivery',async t=>{
 const f=fixture();let round=0;const upstream=configure(t,body=>{assert.match(body.system,/братский стёб/);const input=JSON.parse(body.messages[0].content);
 if(round++===0){assert.deepEqual(input.history,[]);return final('Привет, Дима!');}
 assert.equal(input.history[0].question,'Меня зовут Дима');return final('Ты Дима.');});
 let now=Date.now();const bot=new TelegramGroupBot({...f.options,now:()=>now});
 // Pre-index questions for the same background import behavior used by main.ts.
 const first=update(10,'/ask Меня зовут Дима');await f.store.enqueue([telegramDocument(first.message!)!]);await f.store.work();await bot.process(first);
 assert.equal(f.sent.filter(x=>x.method==='sendMessage').length,1);assert.equal(upstream.mock.callCount(),1);
 await bot.process(first);assert.equal(upstream.mock.callCount(),1);assert.equal(f.sent.filter(x=>x.method==='sendMessage').length,1);
 now+=21000;const next=update(11,'/ask Как меня зовут?');await f.store.enqueue([telegramDocument(next.message!)!]);await f.store.work();await bot.process(next);
 assert.match(f.sent.filter(x=>x.method==='sendMessage')[1].body.text,/Ты Дима/);assert.equal(upstream.mock.callCount(),2);
 const groupChat=(await f.conversations.list())[0];assert.equal((await f.conversations.page(groupChat.id)).turns.length,2);
 assert.equal((await f.store.usage()).calls,2);
});
test('a configured joke uses the creative mode; source IDs and response length stay bounded',async t=>{
 const f=fixture();configure(t,body=>{assert.match(body.system,/именно шутка/);assert.equal(body.tools,undefined);return final('Код работает. Решили его не трогать.');});
 const question=update(12,'/joke про код');await f.store.enqueue([telegramDocument(question.message!)!]);await f.store.work();await f.bot.process(question);
 assert.match(f.sent.find(x=>x.method==='sendMessage')!.body.text,/Код работает/);
 const text=telegramAnswer({answer:'x'.repeat(10000),citations:[{id:'a',title:'Title',content:'Исходный текст',metadata:{author:'Автор',date:'2026-12-04',telegramChatId:'-100123',messageId:'42'}}],sources:[]});
 assert.ok(text.length<=4096);assert.match(text,/https:\/\/t.me\/c\/123\/42/);
});
test('ambiguous send failures are not automatically duplicated; rate limits can safely retry delivery',async()=>{
 const f=fixture();let sends=0;const api:TelegramTransport={async call<T>(method:string){if(method==='sendMessage'){sends++;throw new Error('Network failed after delivery');}return {} as T;}};
 const bot=new TelegramGroupBot({...f.options,api});await assert.rejects(bot.process(update(20,'/help')),/Network failed/);await bot.process(update(20,'/help'));assert.equal(sends,1);
 let attempts=0;const limited:TelegramTransport={async call<T>(){if(attempts++===0)throw new TelegramError(429,1);return {} as T;}};
 const limitedBot=new TelegramGroupBot({...f.options,api:limited});await assert.rejects(limitedBot.process(update(21,'/help')),/429/);await limitedBot.process(update(21,'/help'));assert.equal(attempts,2);
});
test('Telegram client redacts token-bearing URLs from network errors',async t=>{
 const token='123:private_secret_token';t.mock.method(globalThis,'fetch',async()=>{throw new Error('failed URL https://api.telegram.org/bot'+token+'/sendMessage');});
 await assert.rejects(new TelegramApi(token).call('getMe'),(e:any)=>e.message==='TELEGRAM_NETWORK_ERROR'&&!e.message.includes(token));
});

test('connection failures before sending retry the saved answer without another model call',async t=>{
 const f=fixture();let calls=0;const api:TelegramTransport={async call<T>(){if(calls++===0)throw new TelegramNetworkError(true);return {} as T;}};
 const bot=new TelegramGroupBot({...f.options,api});await assert.rejects(bot.process(update(30,'/help')),/TELEGRAM_NETWORK_ERROR/);
 assert.equal((await f.state.delivery(String(identity.id),30))?.status,'ready');await bot.process(update(30,'/help'));assert.equal(calls,2);assert.equal((await f.state.delivery(String(identity.id),30))?.status,'sent');
});
test('Telegram transport retries only provable pre-connection send failures and masks secrets',async t=>{
 let calls=0;t.mock.method(globalThis,'fetch',async()=>{if(calls++===0)throw new Error('connect failed',{cause:{code:'ETIMEDOUT',syscall:'connect'}});return new Response(JSON.stringify({ok:true,result:{message_id:1}}));});
 const api=new TelegramApi('123:private_secret');assert.deepEqual(await api.call('sendMessage',{text:'hello'}),{message_id:1});assert.equal(calls,2);
});

test('group companion uses matching old lore without leaking unrelated chats or requiring citations for jokes',async t=>{
 const store=new MemoryStore();await store.enqueue([
  {title:'Group',text:'Вася опять опоздал на созвон, мы прозвали его Будильником.',metadata:{chat:'123',messageId:'old',author:'Дима',date:'2020-01-01'}},
  {title:'Private',text:'Вася: личная тайна другого чата.',metadata:{chat:'private',messageId:'secret',author:'Вася',date:'2026-01-01'}},
  ...Array.from({length:45},(_,i)=>({title:'Recent',text:'Обсуждение текущих задач '+i,metadata:{chat:'123',messageId:String(i),author:'Друг',date:'2026-12-04T10:'+String(i).padStart(2,'0')+':00Z'}})),
 ]);await store.work();configure(t,body=>{assert.equal(body.tools,undefined);const input=JSON.parse(body.messages[0].content);
 assert.ok(input.lore.some((s:any)=>s.text.includes('Будильником')));assert.ok(!JSON.stringify(input).includes('личная тайна'));assert.match(body.system,/братский стёб/);
 return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({answer:'У Васи даже прозвище «Будильник» опаздывает к началу созвона.'})}],usage:{input_tokens:100,output_tokens:20}}));});
 const result=await new GroupChat(store).generate('Подколи Васю: почему он Будильник?',undefined,[],undefined,{chat:'123'});
 assert.match(result.answer,/Будильник/);assert.deepEqual(result.citations,[]);assert.ok(!telegramAnswer(result).includes('API:'));assert.ok(!telegramAnswer(result).includes('Источники:'));
});

test('group administrators can upload a matching Telegram JSON export without calling the model',async t=>{
 const f=fixture();let downloads=0;const api:TelegramTransport={async call<T>(method:string,body?:Record<string,unknown>){if(method==='getChatMember')return {status:'creator'} as T;f.sent.push({method,body});return {message_id:77} as T;},async downloadJson(){downloads++;return {id:123,name:'Наша группа',messages:[{id:1,type:'message',from:'Вася',from_id:'user8',date:'2020-01-01',text:'Мы прозвали Васю Будильником.'}]};}};
 const upstream=configure(t,()=>{throw new Error('No paid model needed for importing');});const bot=new TelegramGroupBot({...f.options,api});
 const file=update(50,'');file.message!.document={file_id:'export',file_name:'result.json',file_size:1000};await bot.process(file);await f.store.work();
 assert.equal((await f.store.search('Будильником',5,{chat:'123'})).length,1);assert.equal(upstream.mock.callCount(),0);assert.match(f.sent.find(x=>x.method==='sendMessage')!.body.text,/Принял 1 сообщений/);
 await bot.process(file);assert.equal(downloads,1);assert.equal(f.sent.filter(x=>x.method==='sendMessage').length,1);
});
test('JSON imports reject other chats and require group administration before downloading',async()=>{
 const f=fixture();let downloads=0,admin=true;const api:TelegramTransport={async call<T>(method:string,body?:Record<string,unknown>){if(method==='getChatMember')return {status:admin?'administrator':'member'} as T;f.sent.push({method,body});return {message_id:77} as T;},async downloadJson(){downloads++;return {id:456,messages:[{id:1,type:'message',text:'Чужой секрет'}]};}};
 const bot=new TelegramGroupBot({...f.options,api});const file=update(60,'');file.message!.document={file_id:'wrong',file_name:'result.json'};await bot.process(file);assert.match(f.sent.at(-1)!.body.text,/другого чата/);assert.equal((await f.store.stats()).messages,0);
 admin=false;const second=update(61,'');second.message!.document=file.message!.document;await bot.process(second);assert.equal(downloads,1);assert.match(f.sent.at(-1)!.body.text,/администратор/);
 const large=update(62,'');large.message!.document={file_id:'large',file_name:'result.json',file_size:30*1024*1024};await bot.process(large);assert.equal(downloads,1);assert.match(f.sent.at(-1)!.body.text,/20 МБ/);
});

test('export dates align with live UTC message dates and other-group exports remain rejected',()=>{
 const docs=groupHistoryDocuments({id:123,name:'Group',messages:[{id:1,type:'message',from:'Дима',from_id:'user7',date:'2026-12-04T18:00:00',date_unixtime:'1796396400',text:'Встреча'}]},-100123,'supergroup');
 assert.equal(docs[0].metadata.date,new Date(1796396400*1000).toISOString());assert.equal(docs[0].metadata.telegramChatId,'-100123');assert.equal(docs[0].metadata.chat,'123');
 assert.throws(()=>groupHistoryDocuments({id:456,messages:[]},-100123,'supergroup'),/GROUP_EXPORT_MISMATCH/);
});

test('a persistent output limit gets a specific group reply and duplicate delivery is not billed again',async t=>{
 const f=fixture(),logs:string[]=[];const upstream=configure(t,body=>new Response(JSON.stringify({stop_reason:'max_tokens',content:[{type:'text',text:'{"answer":"Обрыв'}],usage:{input_tokens:100,output_tokens:body.max_tokens}})));
 const request=update(70,'/ask Шутку про каждого участника');await f.store.enqueue([telegramDocument(request.message!)!]);await f.store.work();
 const bot=new TelegramGroupBot({...f.options,log:line=>logs.push(line)});await bot.process(request);
 const reply=f.sent.find(x=>x.method==='sendMessage')!.body.text;assert.match(reply,/разобьём/);assert.ok(!reply.includes('Я подвис'));assert.ok(logs.some(l=>l.includes('MODEL_OUTPUT_LIMIT')));
 assert.equal((await f.conversations.page((await f.conversations.list())[0].id)).turns[0].status,'failed');await bot.process(request);
 assert.equal(upstream.mock.callCount(),2);assert.equal(f.sent.filter(x=>x.method==='sendMessage').length,1);assert.equal((await f.store.usage()).calls,2);
});

test('summary reads only the current forum topic, cites original messages and replays without new charges',async t=>{
 const f=fixture(),command=update(33,'/summary@KnowledgeTestBot билеты');
 command.message!.chat.is_forum=true;command.message!.message_thread_id=7;
 assert.equal(telegramQuestion(update(1,'/summary@OtherBot').message!,identity),undefined);
 assert.ok(telegramQuestion(update(1,'/summary').message!,identity)?.summary);
 await f.state.setVoiceMode('999','-100123','7','7','on');
 const docs=[update(29,'Чужая тема'),update(30,'Я куплю билеты в пятницу.'),update(31,'/help'),command]
   .map(u=>telegramDocument({...u.message!,message_thread_id:u.update_id===29?4:7})!);
 await f.store.enqueue(docs.slice(0,3));await f.store.enqueue([docs[3]]);await f.store.work();
 const model=configure(t,body=>{
   const input=JSON.parse(body.messages[0].content);
   assert.equal(input.topic,'билеты');
   assert.deepEqual(input.messages.map((m:any)=>m.messageId),['30']);
   return finalSummary({decisions:[{status:'active',evidence:[{messageId:'30',quote:'Я куплю билеты в пятницу.'}],owner:'Дима',deadline:'пятницу'}]});
 });
 await f.bot.process(command);await f.bot.process(command);
 assert.equal(model.mock.callCount(),1);
 const sent=f.sent.filter(e=>e.method==='sendMessage');assert.equal(sent.length,1);
 assert.match(sent[0].body.text,/Кто — Дима · Когда — пятницу/);
 assert.match(sent[0].body.text,/https:\/\/t.me\/c\/123\/30/);
 assert.equal(sent[0].body.message_thread_id,7);
 assert.equal((await f.store.usage()).calls,1);
});
function finalSummary(value:unknown){
 return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify(value)}],usage:{input_tokens:100,output_tokens:20}}));
}
test('invalid summary is charged once and its unsupported claims never reach Telegram',async t=>{
 const f=fixture(),command=update(51,'/summary');
 for(const u of [update(50,'Что решили?'),command])await f.store.enqueue([telegramDocument(u.message!)!]);
 await f.store.work();
 configure(t,()=>finalSummary({decisions:[{status:'active',evidence:[{messageId:'50',quote:'Купить самолёт'}],owner:null,deadline:null}]}));
 await f.bot.process(command);
 const text=f.sent.find(x=>x.method==='sendMessage')!.body.text;
 assert.match(text,/Не смог подтвердить/);assert.doesNotMatch(text,/самолёт/);
 assert.equal((await f.store.usage()).calls,1);
});

test('natural stats and /stats skip LLM and cooldown, without losing delivery idempotency',async t=>{
 const f=fixture(),model=configure(t,()=>{throw new Error('unexpected model call');});
 await f.bot.process(update(1,'Всем привет!'));await f.store.work();
 const command=update(2,'@KnowledgeTestBot кто сегодня больше всех писал?');
 await f.bot.process(command);await f.bot.process(command);
 await f.bot.process(update(3,'/stats вчера'));
 const answers=f.sent.filter(x=>x.method==='sendMessage');
 assert.equal(answers.length,2);
 assert.match(answers[0].body.text,/Дима — 1/);
 assert.match(answers[1].body.text,/сообщений — 0/);
 assert.equal(model.mock.callCount(),0);
});
test('natural agreement request uses the summary workflow, not the chat model',async t=>{
 const f=fixture(),command=update(4,'@KnowledgeTestBot О чём мы договорились?');
 await f.bot.process(update(1,'Мы пока думаем.'));
 await f.store.enqueue([telegramDocument(command.message!)!]);await f.store.work();
 configure(t,body=>{assert.ok(JSON.parse(body.messages[0].content).messages);return finalSummary({decisions:[]});});
 await f.bot.process(command);
 assert.match(f.sent.find(x=>x.method==='sendMessage')!.body.text,/договорённостей не нашёл/);
});

test('summary feedback accepts only the requester and reports one current vote per delivered result',async t=>{
 const f=fixture(),command=update(90,'/summary');
 command.message!.chat.is_forum=true;command.message!.message_thread_id=7;
 const source=update(89,'Мы решили сыграть вечером.');
 source.message!.chat.is_forum=true;source.message!.message_thread_id=7;
 await f.bot.process(source);
 await f.store.enqueue([telegramDocument(command.message!)!]);await f.store.work();
 const model=configure(t,()=>finalSummary({decisions:[]}));
 await f.bot.process(command);
 const sent=f.sent.find(x=>x.method==='sendMessage')!;
 assert.deepEqual(sent.body.reply_markup.inline_keyboard[0].map((x:any)=>x.callback_data),['summary:90:ok','summary:90:reasons']);

 const click=(id:number,action:string,user=7,messageId=123,chatId=-100123)=>telegramUpdateSchema.parse({
   update_id:id,callback_query:{id:'query-'+id,data:'summary:90:'+action,from:{id:user},
     message:{message_id:messageId,chat:{id:chatId,type:'supergroup',is_forum:true},from:{id:999,is_bot:true}}}
 });
 await f.bot.process(click(91,'reasons',8));
 await f.bot.process(click(92,'ok',7,999));
 await f.bot.process(click(93,'ok',7,123,-100456));
 assert.equal(f.sent.filter(x=>x.method==='editMessageReplyMarkup').length,0);
 await f.bot.process(click(95,'ok'));
 await f.bot.process(click(96,'reasons'));
 const keyboard=f.sent.find(x=>x.method==='editMessageReplyMarkup')!.body.reply_markup.inline_keyboard;
 assert.ok(keyboard.flat().some((x:any)=>x.callback_data==='summary:90:time'));
 await f.bot.process(click(97,'time'));await f.bot.process(click(97,'time'));
 await f.bot.process(click(95,'ok'));
 const stats=update(98,'/summary_stats');stats.message!.chat.is_forum=true;stats.message!.message_thread_id=7;
 await f.bot.process(stats);
 const responses=f.sent.filter(x=>x.method==='sendMessage');
 assert.match(responses[1].body.text,/Отправлено — 1 · оценено — 1/);
 assert.match(responses[1].body.text,/Неверное время — 1/);
 assert.doesNotMatch(responses[1].body.text,/Дима|сыграть/);
 assert.equal(model.mock.callCount(),1);
 assert.ok(f.sent.some(x=>x.method==='answerCallbackQuery'&&x.body.text==='Оценка сохранена.'));
});
