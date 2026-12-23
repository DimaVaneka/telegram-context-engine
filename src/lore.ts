import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {searchTerms} from './search.js';
export type LorePerson={authorId:string;name:string;aliases:string[];messages:number;facts?:{id?:string;title:string;summary:string;quote:string;manual:boolean}[]};
export type LoreEvidence={sourceId:string;messageId:string;author:string;date:string;quote:string};
export type LoreCard={id:string;kind:'person'|'meme'|'event'|'style'|'note';title:string;summary:string;subjects:string[];evidence:LoreEvidence[];manual:boolean};
export type LoreContext={people:LorePerson[];cards:LoreCard[]};
export interface LoreReader{context(chat:string,query:string,sourceIds?:string[],recentCardIds?:string[]):Promise<LoreContext>}
export type LoreSource={seq:string;id:string;content:string;metadata:Record<string,string>};
export type LoreBatch={token:string;chat:string;sources:LoreSource[]};
export type LoreCandidate=Omit<LoreCard,'id'|'manual'>;
export const loreKey=(c:LoreCandidate)=>createHash('sha256').update(JSON.stringify([c.kind,[...c.subjects].sort(),c.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()])).digest('hex');
const peopleSelect='SELECT author_id AS "authorId",name,aliases,messages FROM lore_people';
const cardSelect='SELECT id,kind,title,summary,subjects,evidence,manual FROM lore_cards';
export class LoreMemory implements LoreReader {
 private pool:pg.Pool;
 constructor(url:string){this.pool=new pg.Pool({connectionString:url,max:4});this.pool.on('error',()=>console.error('Lore database unavailable'));}
 async init(){await this.pool.query(await readFile(new URL('../db/009-group-lore.sql',import.meta.url),'utf8'));}
 async sync(chat:string,botId:string){
  await this.pool.query(`INSERT INTO lore_people(chat,author_id,name,aliases,messages,first_date,last_date)
   SELECT $1,i.author_id,(array_agg(c.metadata->>'author' ORDER BY c.metadata->>'date' DESC,c.id))[1],
    array_agg(DISTINCT c.metadata->>'author'),count(DISTINCT c.metadata->>'messageId')::int,min(c.metadata->>'date'),max(c.metadata->>'date')
   FROM chunks c JOIN message_identities i ON i.chat=c.metadata->>'chat' AND i.message_id=c.metadata->>'messageId'
   WHERE c.metadata->>'chat'=$1 AND i.author_id IS NOT NULL AND i.author_id<>$2
   GROUP BY i.author_id ON CONFLICT(chat,author_id) DO UPDATE SET name=excluded.name,aliases=excluded.aliases,messages=excluded.messages,first_date=excluded.first_date,last_date=excluded.last_date`,[chat,'user'+botId]);
  await this.pool.query(`INSERT INTO lore_queue(chat,chunk_id)
   SELECT $1,c.id FROM chunks c LEFT JOIN message_identities i ON i.chat=c.metadata->>'chat' AND i.message_id=c.metadata->>'messageId'
   WHERE c.metadata->>'chat'=$1 AND coalesce(i.author_id,'')<>$2 AND c.content !~ '^\\s*/'
   AND NOT EXISTS(SELECT 1 FROM lore_queue q WHERE q.chat=$1 AND q.chunk_id=c.id)
   ORDER BY c.metadata->>'date',c.metadata->>'messageId',c.id ON CONFLICT DO NOTHING`,[chat,'user'+botId]);
 }
 async people(chat:string){return (await this.pool.query<LorePerson>(peopleSelect+' WHERE chat=$1 ORDER BY messages DESC,author_id LIMIT 100',[chat])).rows;}
 async claim(chat:string,limit=600):Promise<LoreBatch|undefined>{
  const token=randomUUID();
  // Expired leases are fenced; failed batches have a strict two-attempt ceiling.
  await this.pool.query("UPDATE lore_queue SET status='failed',error='Lore worker lease expired' WHERE chat=$1 AND status='running' AND lease_until<=now() AND attempts>=2",[chat]);
  const rows=(await this.pool.query(`UPDATE lore_queue SET status='running',token=$2,lease_until=now()+interval '3 minutes',attempts=attempts+1 WHERE seq IN (
   SELECT seq FROM lore_queue WHERE chat=$1 AND attempts<2 AND ((status='pending' AND available_at<=now()) OR (status='running' AND lease_until<=now())) ORDER BY seq FOR UPDATE SKIP LOCKED LIMIT $3)
   RETURNING seq`,[chat,token,limit])).rows;
  if(!rows.length)return;
  const sources=(await this.pool.query<LoreSource>(`SELECT q.seq::text,c.id,c.content,c.metadata||jsonb_strip_nulls(jsonb_build_object('authorId',i.author_id,'forwardedFrom',i.forwarded_from)) AS metadata
   FROM lore_queue q JOIN chunks c ON c.id=q.chunk_id LEFT JOIN message_identities i ON i.chat=c.metadata->>'chat' AND i.message_id=c.metadata->>'messageId'
   WHERE q.token=$1 AND q.chat=$2 ORDER BY q.seq`,[token,chat])).rows;
  return {token,chat,sources};
 }
 async finish(batch:LoreBatch,cards:LoreCandidate[]){const c=await this.pool.connect();try{await c.query('BEGIN');
  const valid=await c.query("SELECT seq,chunk_id FROM lore_queue WHERE token=$1 AND chat=$2 AND status='running' AND lease_until>now() FOR UPDATE",[batch.token,batch.chat]);
  if(valid.rowCount!==batch.sources.length||valid.rows.some(r=>!batch.sources.some(s=>s.id===r.chunk_id)))throw new Error('LORE_LEASE_EXPIRED');
  // Evidence must exist in the exact claimed batch and exact group even if a model fabricates a reference.
  const sources=new Map(batch.sources.filter(s=>s.metadata.chat===batch.chat).map(s=>[s.id,s]));
  for(const card of cards){
   if(!card.evidence.length||card.evidence.some(e=>!sources.get(e.sourceId)?.content.includes(e.quote)))throw new Error('LORE_INVALID_EVIDENCE');
   await c.query(`INSERT INTO lore_cards(id,chat,key,kind,title,summary,subjects,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
    ON CONFLICT(chat,key) DO UPDATE SET summary=excluded.summary,evidence=excluded.evidence,updated_at=now()
    WHERE NOT lore_cards.manual AND NOT lore_cards.deleted`,[randomUUID(),batch.chat,loreKey(card),card.kind,card.title,card.summary,card.subjects,JSON.stringify(card.evidence)]);
  }
  await c.query("UPDATE lore_queue SET status='done',error=NULL,lease_until=NULL WHERE token=$1 AND chat=$2",[batch.token,batch.chat]);await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 async fail(batch:LoreBatch){await this.pool.query(`UPDATE lore_queue SET status=CASE WHEN attempts>=2 THEN 'failed' ELSE 'pending' END,
  error='Lore extraction failed',available_at=now()+interval '15 seconds',lease_until=NULL WHERE token=$1 AND chat=$2 AND status='running'`,[batch.token,batch.chat]);}
 async retryFailed(chat:string){return (await this.pool.query("UPDATE lore_queue SET status='pending',attempts=0,error=NULL,token=NULL,lease_until=NULL,available_at=now() WHERE chat=$1 AND status='failed'",[chat])).rowCount||0;}
 async status(chat:string){const queue=(await this.pool.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE status='done')::int AS done,
  count(*) FILTER(WHERE status='failed')::int AS failed,count(*) FILTER(WHERE status='running' AND lease_until>now())::int AS running,count(*) FILTER(WHERE status IN ('pending','running'))::int AS pending FROM lore_queue WHERE chat=$1`,[chat])).rows[0];
  const cards=(await this.pool.query("SELECT count(*)::int AS n FROM lore_cards WHERE chat=$1 AND NOT deleted",[chat])).rows[0].n;
  return {...queue,cards,people:(await this.people(chat)).length};}
 async context(chat:string,query:string,sourceIds:string[]=[],recentCardIds:string[]=[]):Promise<LoreContext>{
  const people=await this.people(chat),terms=searchTerms(query),subjectIds=people.filter(p=>p.aliases.some(a=>a.length>2&&query.toLowerCase().includes(a.toLowerCase()))).map(p=>p.authorId);
  const cards=(await this.pool.query<LoreCard>(cardSelect+` WHERE chat=$1 AND NOT deleted ORDER BY
   (manual AND (subjects && $3::text[] OR search @@ websearch_to_tsquery('russian',$2))) DESC,
   (subjects && $3::text[]) DESC,(search @@ websearch_to_tsquery('russian',$2)) DESC,
   EXISTS(SELECT 1 FROM jsonb_array_elements(evidence) e WHERE e->>'sourceId'=ANY($4::text[])) DESC,(id::text=ANY($5::text[])) ASC,manual DESC,(kind='style') DESC,
   CASE WHEN $2='' THEN 0 ELSE ts_rank_cd(search,websearch_to_tsquery('russian',$2)) END DESC,updated_at DESC,id LIMIT 10`,[chat,terms.join(' OR '),subjectIds,sourceIds,recentCardIds])).rows;
  const profiles=(await this.pool.query<{author_id:string;id:string;title:string;summary:string;quote:string;manual:boolean}>(`SELECT DISTINCT ON (s.author_id) s.author_id,c.id,c.title,left(c.summary,300) AS summary,c.evidence->0->>'quote' AS quote,c.manual
   FROM lore_cards c CROSS JOIN LATERAL unnest(c.subjects) s(author_id) WHERE c.chat=$1 AND NOT c.deleted
   ORDER BY s.author_id,c.manual DESC,(c.search @@ websearch_to_tsquery('russian',$2)) DESC,(c.id::text=ANY($3::text[])) ASC,(c.kind='person') DESC,(SELECT max(e->>'date') FROM jsonb_array_elements(c.evidence) e) DESC,c.updated_at DESC,c.id`,[chat,terms.join(' OR '),recentCardIds])).rows;
  return {people:people.map(p=>({...p,facts:profiles.filter(f=>f.author_id===p.authorId).map(f=>({id:f.id,title:f.title,summary:f.summary,quote:f.quote,manual:f.manual}))})),cards};
 }
 async card(chat:string,id:string){if(!/^[a-f0-9-]{8,36}$/i.test(id))return;
  const rows=(await this.pool.query<LoreCard>(cardSelect+" WHERE chat=$1 AND id::text LIKE $2 AND NOT deleted LIMIT 2",[chat,id.toLowerCase()+'%'])).rows;
  return rows.length===1?rows[0]:undefined;
 }
 async remember(chat:string,text:string,source:LoreSource,target?:string):Promise<LoreCard>{
  if(source.metadata.chat!==chat||!source.content.includes(text))throw new Error('LORE_INVALID_EVIDENCE');
  const evidence=[{sourceId:source.id,messageId:source.metadata.messageId,author:source.metadata.author||'',date:source.metadata.date||'',quote:text}];
  if(target){const old=await this.card(chat,target);if(!old)throw new Error('LORE_CARD_NOT_FOUND');
   return (await this.pool.query<LoreCard>(`UPDATE lore_cards SET summary=$3,title=left($3,80),subjects='{}',manual=true,evidence=$4::jsonb,updated_at=now() WHERE chat=$1 AND id=$2 RETURNING id,kind,title,summary,subjects,evidence,manual`,[chat,old.id,text,JSON.stringify(evidence)])).rows[0];}
  const row=(await this.pool.query<LoreCard>(`INSERT INTO lore_cards(id,chat,key,kind,title,summary,evidence,manual) VALUES($1,$2,$3,'note',$4,$5,$6::jsonb,true)
   ON CONFLICT(chat,key) DO UPDATE SET summary=excluded.summary,evidence=excluded.evidence,manual=true,deleted=false,updated_at=now()
   RETURNING id,kind,title,summary,subjects,evidence,manual`,[randomUUID(),chat,'manual:'+source.id,text.slice(0,80),text,JSON.stringify(evidence)])).rows[0];return row;
 }
 async forget(chat:string,id:string){if(!/^[a-f0-9-]{8,36}$/i.test(id))return false;const rows=(await this.pool.query('SELECT id FROM lore_cards WHERE chat=$1 AND id::text LIKE $2 LIMIT 2',[chat,id.toLowerCase()+'%'])).rows;if(rows.length!==1)return false;await this.pool.query('UPDATE lore_cards SET deleted=true,manual=true,updated_at=now() WHERE chat=$1 AND id=$2',[chat,rows[0].id]);return true;}
 async close(){await this.pool.end();}
}
