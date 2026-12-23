import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import type {Chunk} from './domain.js';
import {searchTerms} from './search.js';
export type ChatResponse={answer:string;citations:Chunk[];sources:Chunk[];status?:string;usage?:unknown;retrieval?:unknown};
export type Chat={id:string;title:string;createdAt:string;updatedAt:string;turnCount:number};
export type Turn={id:string;chatId:string;question:string;query?:string|null;status:'pending'|'complete'|'failed';response:ChatResponse|null;error:string|null;createdAt:string;completedAt:string|null;leaseUntil:string};
export type ChatPage={chat:Chat;turns:Turn[];hasMore:boolean;nextBefore:string|null};
export type HistoryPair={question:string;answer:string;authors?:{authorId:string;name:string;chat:string}[];memoryCardIds?:string[]};
export type Recall={id:string;question:string;answer:string;createdAt:string};
export class ConversationError extends Error{constructor(readonly statusCode:number,readonly code:string){super(code);}}
export interface Conversations {
  create():Promise<Chat>;list():Promise<Chat[]>;page(id:string,before?:string):Promise<ChatPage>;
  begin(chatId:string,id:string,question:string,query?:string):Promise<{turn:Turn;created:boolean}>;
  complete(chatId:string,id:string,response:ChatResponse):Promise<Turn>;
  fail(chatId:string,id:string):Promise<void>;
  history(chatId:string,excludeId:string):Promise<HistoryPair[]>;
  recall(chatId:string,query:string):Promise<Recall[]>;
  close():Promise<void>;
}
const interrupted='Предыдущий запрос был прерван. Можно отправить вопрос ещё раз.';
function title(question:string){return [...question.trim().replace(/\s+/g,' ')].slice(0,70).join('');}
function effective(turn:Turn,now=Date.now()):Turn{return turn.status==='pending'&&Date.parse(turn.leaseUntil)<=now?{...turn,status:'failed',error:interrupted}:turn;}
function sameRequest(turn:Turn,question:string,query?:string){if(turn.question!==question||(turn.query||'')!==(query||''))throw new ConversationError(409,'REQUEST_MISMATCH');}
export function conversationContext(turns:Turn[]):HistoryPair[]{
  const result:HistoryPair[]=[];let size=2;
  for(const turn of [...turns].reverse()){
    if(turn.status==='pending')continue;
    const answer=(turn.response?.answer||'').slice(0,8000),question=turn.question;
    const authors=[...new Map((turn.response?.citations||[]).filter(s=>s.metadata.authorId).map(s=>[s.metadata.authorId,{authorId:s.metadata.authorId,name:s.metadata.author||'',chat:s.metadata.chat||''}])).values()].slice(0,8);
    const rawIds=(turn.response?.retrieval as {memoryCardIds?:unknown}|undefined)?.memoryCardIds;
    const memoryCardIds=Array.isArray(rawIds)?rawIds.filter((id):id is string=>typeof id==='string').slice(0,40):[];
    const pair={question,answer,...(authors.length?{authors}:{}),...(memoryCardIds.length?{memoryCardIds}:{})},length=JSON.stringify(pair).length+1;
    if(size+length>24000)break;result.unshift(pair);size+=length;
  }return result;
}
export class MemoryConversations implements Conversations {
  private chats=new Map<string,Chat>();private turns=new Map<string,Turn>();
  constructor(private now:()=>number=Date.now){}
  async create(){const at=new Date(this.now()).toISOString(),chat={id:randomUUID(),title:'Новый чат',createdAt:at,updatedAt:at,turnCount:0};this.chats.set(chat.id,chat);return {...chat};}
  async list(){return [...this.chats.values()].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,100).map(c=>({...c}));}
  private chat(id:string){const c=this.chats.get(id);if(!c)throw new ConversationError(404,'CHAT_NOT_FOUND');return c;}
  private ordered(id:string){return [...this.turns.values()].filter(t=>t.chatId===id).map(t=>effective(t,this.now()));}
  async page(id:string,before?:string){const chat=this.chat(id),all=this.ordered(id);let end=all.length;
    if(before){end=all.findIndex(t=>t.id===before);if(end<0)throw new ConversationError(404,'TURN_NOT_FOUND');}
    const start=Math.max(0,end-50),turns=all.slice(start,end);return {chat:{...chat},turns,hasMore:start>0,nextBefore:start>0?turns[0].id:null};}
  async begin(chatId:string,id:string,question:string,query?:string){
    const chat=this.chat(chatId),existing=this.turns.get(id);
    if(existing){if(existing.chatId!==chatId)throw new ConversationError(409,'REQUEST_MISMATCH');sameRequest(existing,question,query);return {turn:effective(existing,this.now()),created:false};}
    for(const turn of this.ordered(chatId)){if(turn.status==='pending')throw new ConversationError(409,'CHAT_BUSY');const original=this.turns.get(turn.id)!;if(original.status==='pending')this.turns.set(turn.id,turn);}
    const at=new Date(this.now()).toISOString(),turn:Turn={id,chatId,question,query,status:'pending',response:null,error:null,createdAt:at,completedAt:null,leaseUntil:new Date(this.now()+120000).toISOString()};
    this.turns.set(id,turn);if(chat.turnCount===0)chat.title=title(question);chat.turnCount++;chat.updatedAt=at;return {turn:{...turn},created:true};
  }
  async complete(chatId:string,id:string,response:ChatResponse){const turn=this.turns.get(id);if(!turn||turn.chatId!==chatId||effective(turn,this.now()).status!=='pending')throw new ConversationError(409,'TURN_EXPIRED');
    turn.status='complete';turn.response=response;turn.completedAt=new Date(this.now()).toISOString();this.chat(chatId).updatedAt=turn.completedAt;return {...turn};}
  async fail(chatId:string,id:string){const t=this.turns.get(id);if(t?.chatId===chatId&&t.status==='pending'){t.status='failed';t.error='Не удалось получить ответ. Можно отправить вопрос ещё раз.';}}
  async history(chatId:string,excludeId:string){this.chat(chatId);return conversationContext(this.ordered(chatId).filter(t=>t.id!==excludeId).slice(-20));}
  async recall(chatId:string,query:string){this.chat(chatId);const terms=searchTerms(query),all=this.ordered(chatId).filter(t=>t.status!=='pending');
    const found=terms.length?all.map(t=>({t,score:terms.filter(s=>(t.question+' '+(t.response?.answer||'')).toLowerCase().includes(s)).length})).filter(x=>x.score).sort((a,b)=>b.score-a.score).slice(0,6).map(x=>x.t):all.slice(0,6);
    return found.map(t=>({id:t.id,question:t.question,answer:(t.response?.answer||'').slice(0,3000),createdAt:t.createdAt}));}
  async close(){}
}
const chatSql=`SELECT c.id,c.title,c.created_at AS "createdAt",c.updated_at AS "updatedAt",(SELECT count(*)::int FROM conversation_turns t WHERE t.chat_id=c.id) AS "turnCount" FROM conversations c`;
const turnSql=`SELECT id,chat_id AS "chatId",question,query,status,response,error,created_at AS "createdAt",completed_at AS "completedAt",lease_until AS "leaseUntil" FROM conversation_turns`;
function dates<T extends Chat|Turn>(row:T):T{const r={...row} as any;for(const key of ['createdAt','updatedAt','completedAt','leaseUntil'])if(r[key] instanceof Date)r[key]=r[key].toISOString();return r;}
export class PostgresConversations implements Conversations {
  private pool:pg.Pool;
  constructor(url:string){this.pool=new pg.Pool({connectionString:url,max:3});this.pool.on('error',()=>console.error('Conversation database connection lost; pool will reconnect'));}
  async init(){await this.pool.query(await readFile(new URL('../db/007-conversations.sql',import.meta.url),'utf8'));}
  async create(){const id=randomUUID();await this.pool.query("INSERT INTO conversations(id,title) VALUES($1,'Новый чат')",[id]);return this.chat(id);}
  async list(){return (await this.pool.query<Chat>(chatSql+' ORDER BY c.updated_at DESC,c.id LIMIT 100')).rows.map(dates);}
  private async chat(id:string){const row=(await this.pool.query<Chat>(chatSql+' WHERE c.id=$1',[id])).rows[0];if(!row)throw new ConversationError(404,'CHAT_NOT_FOUND');return dates(row);}
  async page(id:string,before?:string){const chat=await this.chat(id);if(before){const valid=await this.pool.query('SELECT id FROM conversation_turns WHERE id=$1 AND chat_id=$2',[before,id]);if(!valid.rowCount)throw new ConversationError(404,'TURN_NOT_FOUND');}
    const rows=(await this.pool.query<Turn>(turnSql+` WHERE chat_id=$1 AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM conversation_turns WHERE id=$2 AND chat_id=$1)) ORDER BY created_at DESC,id DESC LIMIT 51`,[id,before||null])).rows;
    const hasMore=rows.length>50,turns=rows.slice(0,50).reverse().map(t=>effective(dates(t)));return {chat,turns,hasMore,nextBefore:hasMore?turns[0].id:null};}
  async begin(chatId:string,id:string,question:string,query?:string){const c=await this.pool.connect();try{
    await c.query('BEGIN');const chat=await c.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE',[chatId]);if(!chat.rowCount)throw new ConversationError(404,'CHAT_NOT_FOUND');
    const old=(await c.query<Turn>(turnSql+' WHERE id=$1',[id])).rows[0];if(old){if(old.chatId!==chatId)throw new ConversationError(409,'REQUEST_MISMATCH');sameRequest(old,question,query);await c.query('COMMIT');return {turn:effective(dates(old)),created:false};}
    await c.query("UPDATE conversation_turns SET status='failed',error=$2 WHERE chat_id=$1 AND status='pending' AND lease_until<=now()",[chatId,interrupted]);
    if((await c.query("SELECT id FROM conversation_turns WHERE chat_id=$1 AND status='pending' AND lease_until>now()",[chatId])).rowCount)throw new ConversationError(409,'CHAT_BUSY');
    await c.query("UPDATE conversations SET updated_at=now(),title=CASE WHEN NOT EXISTS(SELECT 1 FROM conversation_turns WHERE chat_id=$1) THEN $2 ELSE title END WHERE id=$1",[chatId,title(question)]);
    await c.query("INSERT INTO conversation_turns(id,chat_id,question,query,status,lease_until) VALUES($1,$2,$3,$4,'pending',now()+interval '2 minutes')",[id,chatId,question,query||null]);
    const turn=(await c.query<Turn>(turnSql+' WHERE id=$1',[id])).rows[0];await c.query('COMMIT');return {turn:dates(turn),created:true};
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
  async complete(chatId:string,id:string,response:ChatResponse){const c=await this.pool.connect();try{await c.query('BEGIN');
    await c.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE',[chatId]);
    const result=await c.query("UPDATE conversation_turns SET status='complete',response=$3::jsonb,completed_at=now() WHERE id=$1 AND chat_id=$2 AND status='pending' AND lease_until>now() RETURNING id",[id,chatId,JSON.stringify(response)]);
    if(!result.rowCount)throw new ConversationError(409,'TURN_EXPIRED');await c.query('UPDATE conversations SET updated_at=now() WHERE id=$1',[chatId]);
    const turn=(await c.query<Turn>(turnSql+' WHERE id=$1',[id])).rows[0];await c.query('COMMIT');return dates(turn);
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
  async fail(chatId:string,id:string){await this.pool.query("UPDATE conversation_turns SET status='failed',error='Не удалось получить ответ. Можно отправить вопрос ещё раз.' WHERE id=$1 AND chat_id=$2 AND status='pending'",[id,chatId]);}
  async history(chatId:string,excludeId:string){const rows=(await this.pool.query<Turn>(turnSql+" WHERE chat_id=$1 AND id<>$2 AND (status<>'pending' OR lease_until<=now()) ORDER BY created_at DESC,id DESC LIMIT 20",[chatId,excludeId])).rows;return conversationContext(rows.reverse().map(t=>effective(dates(t))));}
  async recall(chatId:string,query:string){const terms=searchTerms(query);const rows=(await this.pool.query<Recall>(`SELECT id,question,left(coalesce(response->>'answer',''),3000) AS answer,created_at AS "createdAt" FROM conversation_turns
    WHERE chat_id=$1 AND (status<>'pending' OR lease_until<=now()) AND ($2='' OR to_tsvector('russian',question||' '||coalesce(response->>'answer','')) @@ websearch_to_tsquery('russian',$2) OR to_tsvector('simple',question||' '||coalesce(response->>'answer','')) @@ websearch_to_tsquery('simple',$2))
    ORDER BY CASE WHEN $2='' THEN created_at END ASC,created_at DESC,id LIMIT 6`,[chatId,terms.join(' OR ')])).rows;
    return rows.map(r=>({...r,createdAt:new Date(r.createdAt).toISOString()}));}
  async close(){await this.pool.end();}
}
