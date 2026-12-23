import {readFile} from 'node:fs/promises';
import {PostgresStore} from './store.js';
import {documentSchema} from './domain.js';
import {telegramSourceChat} from './telegram.js';
import {groupHistoryDocuments} from './group-import.js';
const file=process.argv[2];
if(!file||!process.env.DATABASE_URL)throw new Error('Provide the Telegram JSON export path and DATABASE_URL');
const allowed=(process.env.TELEGRAM_ALLOWED_CHAT_IDS||'').split(',').map(s=>s.trim()).filter(Boolean);
const sourceIds=allowed.map(id=>telegramSourceChat(Number(id),id.startsWith('-100')?'supergroup':'group'));
const data=JSON.parse(await readFile(file,'utf8'));let sourceId=String(data.id||'');
if(allowed.includes(sourceId))sourceId=telegramSourceChat(Number(sourceId),sourceId.startsWith('-100')?'supergroup':'group');
if(!sourceIds.includes(sourceId))throw new Error('This export does not belong to an allowed bot group. Check the exported chat ID.');
const target=allowed.find((_,i)=>sourceIds[i]===sourceId)!;
const docs=groupHistoryDocuments(data,Number(target),target.startsWith('-100')?'supergroup':'group'),store=new PostgresStore(process.env.DATABASE_URL);
try{await store.init();let queued=0;
 for(let i=0;i<docs.length;i+=100){const batch=docs.slice(i,i+100).map(d=>documentSchema.parse(d));await store.enqueue(batch);queued+=batch.length;}
 console.log(JSON.stringify({group:data.name||sourceId,messagesQueued:queued,note:'The group-bot worker will finish import and embedding indexing. Existing document IDs are idempotent.'}));
}finally{await store.close();}
