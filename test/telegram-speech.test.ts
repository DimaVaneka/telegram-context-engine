import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.js';
import {MemoryConversations} from '../src/conversations.js';
import {MemoryTelegramState} from '../src/telegram-state.js';
import {GroupChat} from '../src/group-chat.js';
import {HttpSpeech} from '../src/speech.js';
import {scopedStore} from '../src/scoped-store.js';
import {TelegramApi,TelegramGroupBot,TelegramNetworkError,telegramUpdateSchema,type TelegramUpdate,type TelegramTransport} from '../src/telegram.js';

const identity={id:999,username:'TestBot'};
function update(id:number,text?:string):TelegramUpdate{return {update_id:id,message:{message_id:id,date:1796394000,chat:{id:-123,type:'group',title:'Group'},from:{id:7,first_name:'Друг'},text}};}
function setup(){
 const store=new MemoryStore(),enqueue=store.enqueue.bind(store);store.enqueue=async docs=>{const job=await enqueue(docs);await store.work();return job;};
 const state=new MemoryTelegramState(),conversations=new MemoryConversations(),sent:{method:string;body:any;audio?:Uint8Array}[]=[],counts={stt:0,tts:0,model:0,download:0};
 const api:TelegramTransport={async call<T>(method:string,body?:Record<string,unknown>){sent.push({method,body});return {message_id:1000+sent.length} as T;},async downloadVoice(){counts.download++;return Buffer.from('OggS-input');},async sendVoice(body,audio){sent.push({method:'sendVoice',body,audio});return {message_id:1000+sent.length};}};
 const speech={async transcribe(){counts.stt++;return 'Контекст, расскажи шутку про опоздания';},async synthesize(){counts.tts++;return Buffer.from('OggS-output');}};
 const generation={async generate(){counts.model++;return {answer:'Пять минут — это образ жизни.',citations:[],sources:[]};}};
 const options={identity,groups:new Set(['-123']),humor:'light' as const,store,state,conversations,api,speech,generation};
 return {options,store,state,conversations,sent,counts,bot:new TelegramGroupBot(options)};
}

test('spoken address transcribes once, generates a voice answer and archives both sides without duplicate billing',async()=>{
 const f=setup(),request=update(1);request.message!.voice={file_id:'voice',duration:4,file_size:100};
 assert.equal(telegramUpdateSchema.safeParse(request).success,true);await f.bot.process(request);await f.bot.process(request);
 assert.deepEqual(f.counts,{stt:1,tts:1,model:1,download:1});const result=f.sent.filter(s=>s.method==='sendVoice');assert.equal(result.length,1);assert.equal(Buffer.from(result[0].audio!).toString(),'OggS-output');
 assert.match((await f.store.search('опоздания',2,{chat:'123'}))[0].content,/Контекст/);assert.equal((await f.state.delivery('999',1))?.voice,undefined);
 const own=await f.store.search('образ жизни',2,{chat:'123'});assert.equal(own[0].metadata.authorId,'user999');
});

test('ordinary voice is indexed without an unsolicited answer and private groups are not downloaded',async()=>{
 const f=setup();f.options.speech.transcribe=async()=>{f.counts.stt++;return 'Сегодня встречаемся вечером';};
 const request=update(2);request.message!.voice={file_id:'ordinary',duration:3};await f.bot.process(request);await f.bot.process(request);
 assert.equal(f.counts.stt,1);assert.equal(f.counts.model,0);assert.equal(f.sent.length,0);assert.equal((await f.store.search('вечером',2,{chat:'123'})).length,1);
 request.update_id=3;request.message!.chat.id=-456;await f.bot.process(request);assert.equal(f.counts.download,1);
});

test('reply voice activates the bot without its name and personal voice preferences do not affect other users',async()=>{
 const f=setup();await f.bot.process(update(4,'/voice off'));assert.equal(await f.state.voiceMode('999','-123','0','7'),'off');assert.equal(await f.state.voiceMode('999','-123','0','8'),'auto');
 f.options.speech.transcribe=async()=>{f.counts.stt++;return 'И ещё одну шутку';};const request=update(5);request.message!.voice={file_id:'reply',duration:3};request.message!.reply_to_message={message_id:40,from:{id:999},text:'Предыдущая реплика'};
 await f.bot.process(request);assert.equal(f.counts.model,1);assert.equal(f.counts.tts,0);assert.equal(f.sent.filter(s=>s.method==='sendVoice').length,0);
});

test('say requests voice once and failed synthesis falls back to the saved text without a second model call',async()=>{
 const f=setup();f.options.speech.synthesize=async()=>{f.counts.tts++;throw new Error('unavailable');};await f.bot.process(update(6,'/say привет'));
 assert.equal(f.counts.model,1);assert.equal(f.counts.tts,1);assert.match(f.sent.find(s=>s.method==='sendMessage')!.body.text,/отвечаю текстом/);
 await f.bot.process(update(6,'/say привет'));assert.equal(f.counts.model,1);assert.equal(f.counts.tts,1);
});

test('safe voice delivery retries reuse persisted audio, transcript and model result',async()=>{
 const f=setup();let sends=0;f.options.api.sendVoice=async(body,audio)=>{sends++;if(sends===1)throw new TelegramNetworkError(true);f.sent.push({method:'sendVoice',body,audio});return {message_id:444};};
 const request=update(7);request.message!.voice={file_id:'retry',duration:4};await assert.rejects(f.bot.process(request),/TELEGRAM_NETWORK_ERROR/);assert.equal((await f.state.delivery('999',7))?.status,'ready');
 assert.ok((await f.state.delivery('999',7))?.voice);await f.bot.process(request);assert.equal(sends,2);assert.equal(f.counts.model,1);assert.equal(f.counts.stt,1);assert.equal(f.counts.tts,1);
});

test('long addressed voices are rejected before download or inference',async()=>{
 const f=setup(),request=update(8);request.message!.voice={file_id:'long',duration:121};request.message!.reply_to_message={message_id:1,from:{id:999}};
 await f.bot.process(request);assert.deepEqual(f.counts,{stt:0,tts:0,model:0,download:0});assert.match(f.sent.find(s=>s.method==='sendMessage')!.body.text,/двух минут/);
});

test('reply snapshots survive parsing and reach generation when the original is absent from the archive',async()=>{
 const f=setup(),request=update(9,'@TestBot пошути про это');request.message!.reply_to_message={message_id:500,from:{id:12,first_name:'Паша'},text:'Я опять опоздал на поезд',date:1700000000};
 let options:any;f.options.generation.generate=async(...args:any[])=>{options=args[4];return {answer:'Шутка',sources:[],citations:[]};};await f.bot.process(telegramUpdateSchema.parse(request));
 assert.equal(options.replyTo,'500');assert.equal(options.replySource.content,'Я опять опоздал на поезд');assert.equal(options.replySource.metadata.authorId,'user12');
});

test('bounded reply ancestors include old context, avoid cycles and enforce chat scope',async()=>{
 const store=new MemoryStore();await store.enqueue([
  {title:'A',text:'Исходная история',metadata:{chat:'123',messageId:'1',replyTo:'2'}},
  {title:'B',text:'Продолжение истории',metadata:{chat:'123',messageId:'2',replyTo:'1'}},
  {title:'Reply',text:'Ответ участника',metadata:{chat:'123',messageId:'3',replyTo:'2'}},
  {title:'Secret',text:'Секрет чужого чата',metadata:{chat:'456',messageId:'1'}},
 ]);await store.work();const thread=await scopedStore(store,'123').thread('456','2',12);assert.equal(thread.length,3);assert.ok(thread.every(s=>s.metadata.chat==='123'));
});

test('group generation receives the exact reply target and its old ancestors even outside recent context',async t=>{
 const store=new MemoryStore();await store.enqueue([
  {title:'Old',text:'Паша потерял билет на поезд',metadata:{chat:'123',messageId:'1',date:'2020-01-01'}},
  {title:'Old reply',text:'Буду покупать новый',metadata:{chat:'123',messageId:'2',replyTo:'1',date:'2020-01-02'}},
  ...Array.from({length:45},(_,i)=>({title:'Recent',text:'Разговор про погоду '+i,metadata:{chat:'123',messageId:String(100+i),date:'2026-12-04'}})),
 ]);await store.work();const saved=[process.env.ANTHROPIC_API_KEY,process.env.ANTHROPIC_MODEL];process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='test';t.after(()=>{for(const [i,key]of ['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'].entries()){if(saved[i]===undefined)delete process.env[key];else process.env[key]=saved[i];}});
 t.mock.method(globalThis,'fetch',async(_url:unknown,init?:RequestInit)=>{const body=JSON.parse(String(init?.body)),input=JSON.parse(body.messages[0].content);assert.equal(input.replyToMessageId,'2');assert.equal(input.replyContext[0].messageId,'2');assert.ok(input.replyContext.some((s:any)=>s.text.includes('потерял билет')));return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({answer:'Паша уже коллекционирует билеты.'})}]}));});
 const result=await new GroupChat(store).generate('Пошути про это',undefined,[],undefined,{chat:'123',replyTo:'2'});assert.match(result.answer,/Паша/);
});

test('Telegram voice upload uses multipart and masks token-bearing download errors',async t=>{
 const api=new TelegramApi('123:secret_value');let upload=false;t.mock.method(globalThis,'fetch',async(url:unknown,init?:RequestInit)=>{
  if(String(url).endsWith('/sendVoice')){assert.ok(init?.body instanceof FormData);assert.equal(init.body.get('chat_id'),'-123');assert.ok(init.body.get('voice') instanceof Blob);upload=true;return new Response(JSON.stringify({ok:true,result:{message_id:1}}));}
  if(String(url).endsWith('/getFile'))return new Response(JSON.stringify({ok:true,result:{file_path:'voice/file.oga'}}));
  throw new Error(String(url));
 });await api.sendVoice({chat_id:-123},Buffer.from('OggS-test'));assert.equal(upload,true);await assert.rejects(api.downloadVoice('file'),(e:any)=>e.message==='TELEGRAM_FILE_UNAVAILABLE'&&!e.message.includes('secret_value'));
});

test('speech client rejects oversized downloads and invalid synthesized formats',async t=>{
 t.mock.method(globalThis,'fetch',async()=>new Response('not audio'));await assert.rejects(new HttpSpeech('http://speech').synthesize('Привет'),/INVALID_SPEECH_AUDIO/);
});
