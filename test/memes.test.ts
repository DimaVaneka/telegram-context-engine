import {test} from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {MemeGenerator,renderMeme} from '../src/memes.js';
import {traceData} from '../src/observability.js';
import {scoreGroupAnswer} from '../src/group-evaluation.js';
import {MemoryStore} from '../src/store.js';
import {MemoryConversations} from '../src/conversations.js';
import {MemoryTelegramState} from '../src/telegram-state.js';
import {TelegramGroupBot,TelegramNetworkError,TelegramApi,type TelegramTransport} from '../src/telegram.js';

const spec={format:'news' as const,headline:'Владос объявил дату выхода из телефона',punchline:'Релиз снова перенесён. Тестировщики не смогли до него дозвониться.'};
test('all meme layouts render real bounded JPEG with Cyrillic and escaped markup',async()=>{
 for(const format of ['news','card','poster'] as const){const bytes=await renderMeme({...spec,format,punchline:spec.punchline+' <script> & "кавычки"'}),meta=await sharp(bytes).metadata();assert.equal(meta.width,1200);assert.equal(meta.height,900);assert.equal(meta.format,'jpeg');assert.ok(bytes.length<1024*1024);}
});
test('meme generation receives same-group lore only and meters the model call',async t=>{
 const store=new MemoryStore();await store.enqueue([{title:'Group',text:'Владоса опять застали в телефоне',metadata:{chat:'one',messageId:'1'}},{title:'Private',text:'СЕКРЕТ-ЧУЖОГО-ЧАТА',metadata:{chat:'two',messageId:'1'}}]);await store.work();
 const saved=[process.env.ANTHROPIC_API_KEY,process.env.ANTHROPIC_MODEL];process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='test';t.after(()=>{for(const[i,k]of ['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'].entries()){if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];}});
 t.mock.method(globalThis,'fetch',async(_url:unknown,init?:RequestInit)=>{assert.ok(!String(init?.body).includes('СЕКРЕТ-ЧУЖОГО-ЧАТА'));assert.ok(String(init?.body).includes('телефон'));return new Response(JSON.stringify({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify(spec)}],usage:{input_tokens:100,output_tokens:50}}));});
 const result=await new MemeGenerator(store).generate('Мем про Владоса',undefined,[],undefined,{chat:'one'});assert.match(result.answer,/Релиз/);assert.equal((await store.usage()).calls,1);
});
test('meme photo retry reuses persisted JPEG and does not regenerate the caption',async()=>{
 const store=new MemoryStore(),enqueue=store.enqueue.bind(store);store.enqueue=async docs=>{const job=await enqueue(docs);await store.work();return job;};const state=new MemoryTelegramState();let calls=0,sends=0;let original:Uint8Array|undefined;
 const api:TelegramTransport={async call<T>(){return {} as T;},async sendPhoto(body,photo){sends++;assert.match(String(body.caption),/Пародия/);if(sends===1){original=photo;throw new TelegramNetworkError(true);}assert.deepEqual(photo,original);return {message_id:99};}};
 const memes={async generate(){calls++;return {answer:spec.headline+'\n'+spec.punchline,citations:[],sources:[],retrieval:{meme:spec}};}};
 const bot=new TelegramGroupBot({identity:{id:999,username:'TestBot'},groups:new Set(['-123']),humor:'light',store,conversations:new MemoryConversations(),state,api,memes,generation:{async generate(){throw new Error('Wrong generation engine');}}});
 const update={update_id:1,message:{message_id:1,date:1,chat:{id:-123,type:'group'},from:{id:7},text:'/meme про Владоса'}};
 await assert.rejects(bot.process(update),/TELEGRAM_NETWORK_ERROR/);assert.ok((await state.delivery('999',1))?.photo);await bot.process(update);await bot.process(update);assert.equal(calls,1);assert.equal(sends,2);assert.equal((await state.delivery('999',1))?.photo,undefined);
});
test('photo upload uses multipart and never puts bot credentials in the form',async t=>{
 t.mock.method(globalThis,'fetch',async(_url:unknown,init?:RequestInit)=>{assert.ok(init?.body instanceof FormData);assert.ok(init.body.get('photo') instanceof Blob);assert.equal(init.body.get('chat_id'),'-123');assert.equal(init.body.get('token'),null);return new Response(JSON.stringify({ok:true,result:{message_id:1}}));});
 await new TelegramApi('123:secret_value').sendPhoto({chat_id:-123},await renderMeme(spec));
});
test('trace data masks credentials and binary data and keeps useful bounded text',()=>{
 const value=traceData({authorization:'Bearer secret',nested:{apiKey:'private'},text:'hello sk-ant-abcdefghijklmnopqrstuvwxyz012345',audio:Buffer.alloc(10)}) as any;
 assert.equal(value.authorization,'[redacted]');assert.equal(value.nested.apiKey,'[redacted]');assert.ok(!value.text.includes('abcdefghijklmnopqrstuvwxyz'));assert.deepEqual(value.audio,{bytes:10});
});
test('answer evaluation checks explicit constraints without claiming to measure humor',()=>{
 const item={id:'one',question:'Номинации',required:['Маша'],forbidden:['пиво'],minLines:2,maxChars:200};assert.equal(scoreGroupAnswer('Маша — дизайнер.\nАнтон — спортсмен.',item).passed,true);const bad=scoreGroupAnswer('Маша любит пиво.',item);assert.equal(bad.passed,false);assert.equal(bad.checks.forbidden,false);assert.equal(bad.checks.lines,false);
});
