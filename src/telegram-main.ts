import {stopTracing} from './observability.js';
import {MemoryStore,PostgresStore} from './store.js';
import {MemoryConversations,PostgresConversations} from './conversations.js';
import {MemoryTelegramState,PostgresTelegramState} from './telegram-state.js';
import {HttpEmbedder} from './embeddings.js';
import {ReminderBook} from './reminders.js';
import {startReminderQueue} from './reminder-queue.js';
import {PostgresTelegramInbox} from './telegram-inbox.js';
import {startTelegramBot,TelegramApi} from './telegram.js';
import {LoreMemory} from './lore.js';
import {workLore} from './lore-extractor.js';
import {telegramSourceChat} from './telegram.js';
import {GroupChat} from './group-chat.js';
import {HttpSpeech} from './speech.js';
import {MemeGenerator} from './memes.js';

const token=process.env.TELEGRAM_BOT_TOKEN?.trim(),groups=(process.env.TELEGRAM_ALLOWED_CHAT_IDS||'').split(',').map(s=>s.trim()).filter(Boolean);
if(!token||!groups.length||groups.some(s=>!/^-[0-9]+$/.test(s)))throw new Error('TELEGRAM_CONFIG_REQUIRED');
const embedder=process.env.EMBEDDING_URL?new HttpEmbedder(process.env.EMBEDDING_URL):undefined;
const store=process.env.DATABASE_URL?new PostgresStore(process.env.DATABASE_URL,embedder):new MemoryStore(embedder);
const conversations=process.env.DATABASE_URL?new PostgresConversations(process.env.DATABASE_URL):new MemoryConversations();
const state=process.env.DATABASE_URL?new PostgresTelegramState(process.env.DATABASE_URL):new MemoryTelegramState();
const inbox=process.env.DATABASE_URL?new PostgresTelegramInbox(process.env.DATABASE_URL):undefined;
const memory=process.env.DATABASE_URL?new LoreMemory(process.env.DATABASE_URL):undefined;
const speech=process.env.SPEECH_URL?new HttpSpeech(process.env.SPEECH_URL):undefined;
const reminders=process.env.DATABASE_URL&&process.env.REMINDER_REDIS_HOST?new ReminderBook(process.env.DATABASE_URL):undefined;
let queue:ReturnType<typeof startReminderQueue>|undefined;
if(reminders)await reminders.init();
if(memory)await memory.init();
let working=false,indexing=false,loreWorking=false,stopping=false,nextIndexAt=0,nextLoreAt=0,lastLoreAt=Date.now();
if(store instanceof PostgresStore)await store.init();if(conversations instanceof PostgresConversations)await conversations.init();if(state instanceof PostgresTelegramState)await state.init();if(inbox)await inbox.init();
const timer=setInterval(async()=>{if(working||stopping)return;working=true;try{await store.work();}catch{console.error('Group import failed; will retry');}finally{working=false;}},500);
const indexTimer=embedder?setInterval(async()=>{if(indexing||stopping||Date.now()<nextIndexAt)return;indexing=true;try{if(!await store.indexBatch(128))nextIndexAt=Date.now()+10000;}catch{nextIndexAt=Date.now()+5000;console.error('Group embeddings unavailable; will retry');}finally{indexing=false;}},250):undefined;
const style=process.env.TELEGRAM_STYLE==='neutral'?'neutral':process.env.TELEGRAM_STYLE==='friendly'?'friendly':'banter';
let bot:Awaited<ReturnType<typeof startTelegramBot>>|undefined;
const loreTimer=memory?setInterval(async()=>{if(loreWorking||stopping||!bot||Date.now()<nextLoreAt)return;loreWorking=true;try{for(const raw of groups){const chat=telegramSourceChat(Number(raw),raw.startsWith('-100')?'supergroup':'group');await memory.sync(chat,String(bot.identity.id));const status=await memory.status(chat),pending=status.pending;if(status.running>0){nextLoreAt=Date.now()+60000;continue;}if(pending>=40||pending>0&&Date.now()-lastLoreAt>=600000){if(await workLore(memory,store,chat,console.log))lastLoreAt=Date.now();else nextLoreAt=Date.now()+60000;}else nextLoreAt=Date.now()+60000;}}catch{nextLoreAt=Date.now()+60000;console.error('Lore background update failed; will retry');}finally{loreWorking=false;}},5000):undefined;
async function stop(){if(stopping)return;stopping=true;await bot?.stop();await inbox?.close();await queue?.close();await reminders?.close();clearInterval(timer);if(loreTimer)clearInterval(loreTimer);if(indexTimer)clearInterval(indexTimer);while(working||indexing||loreWorking)await new Promise(r=>setTimeout(r,50));if(!bot)await state.close();if(memory)await memory.close();await conversations.close();await store.close();await stopTracing();}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void stop();});
try{bot=await startTelegramBot({token,groups,humor:process.env.TELEGRAM_HUMOR==='off'?'off':'light',store,conversations,state,
  inbox,memory,speech,reminders,memes:new MemeGenerator(store,memory),generation:new GroupChat(store,style,event=>console.log(JSON.stringify({event:'group_model_response',...event})),memory),log:message=>console.log(message)});
  if(reminders)queue=startReminderQueue({book:reminders,api:new TelegramApi(token),store,bot:String(bot.identity.id),groups,host:process.env.REMINDER_REDIS_HOST!});
  void bot.done.then(async()=>{if(!stopping){console.error('Telegram polling stopped; restarting');await stop();process.exitCode=1;}});}
catch(e){console.error(e instanceof Error&&/^TELEGRAM_/.test(e.message)?e.message:'Telegram startup failed');await stop();process.exitCode=1;}
