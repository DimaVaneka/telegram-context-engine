import {LoreMemory} from './lore.js';
import {workLore} from './lore-extractor.js';
import {PostgresStore} from './store.js';
import {TelegramApi,telegramSourceChat} from './telegram.js';
import {setTimeout as delay} from 'node:timers/promises';
if(!process.env.DATABASE_URL||!process.env.TELEGRAM_BOT_TOKEN)throw new Error('LORE_CONFIG_REQUIRED');
const memory=new LoreMemory(process.env.DATABASE_URL),store=new PostgresStore(process.env.DATABASE_URL),api=new TelegramApi(process.env.TELEGRAM_BOT_TOKEN);
try{await memory.init();const me=await api.call<{id:number}>('getMe');
 for(const raw of (process.env.TELEGRAM_ALLOWED_CHAT_IDS||'').split(',').map(s=>s.trim()).filter(Boolean)){
  const chat=telegramSourceChat(Number(raw),raw.startsWith('-100')?'supergroup':'group');await memory.sync(chat,String(me.id));if(process.argv.includes('--retry-failed'))await memory.retryFailed(chat);console.log(JSON.stringify({event:'lore_start',...await memory.status(chat)}));
  if(process.argv.includes('--status'))continue;
  if(process.argv.includes('--once')){await workLore(memory,store,chat,console.log);console.log(JSON.stringify({event:'lore_sample',...await memory.status(chat)}));continue;}
  async function run(){for(;;){if(await workLore(memory,store,chat,console.log))continue;const status=await memory.status(chat);if(!status.pending)break;await delay(2000);}}
  const results=await Promise.allSettled([run(),run()]);for(const r of results)if(r.status==='rejected')throw r.reason;console.log(JSON.stringify({event:'lore_complete',...await memory.status(chat)}));if((await memory.status(chat)).failed)process.exitCode=1;
 }
}finally{await memory.close();await store.close();}
