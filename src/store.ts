import type {ActivityWindow,ActivityRow} from './group-routing.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import {searchTerms} from './search.js';
import {summarizeUsage,type UsageEvent,type UsageSummary} from './usage.js';
import { canonical, chunkDocuments, documentBase, hash, type Chunk, type Document, type Job } from './domain.js';
import {reciprocalRankFusion,usableVector,vectorLiteral,type Embedder} from './embeddings.js';

export type SearchOptions={author?:string;authorId?:string;chat?:string;order?:'relevance'|'oldest'|'newest';mode?:'keyword'|'semantic'|'hybrid'};
export type Author={name:string;authorId:string|null;chat:string;chatTitle:string;messages:number;firstDate:string;lastDate:string;example:string};
export type MessageIdentity={chat:string;messageId:string;authorId?:string;forwardedFrom?:string};
export type RetrievalStatus={mode:'keyword'|'hybrid';model:string|null;total:number;indexed:number;skipped:number;pending:number;identifiedMessages:number;error:string|null};
const identityKey=(chat:string,messageId:string)=>JSON.stringify([chat,messageId]);
const documentIdentities=(documents:Document[]):MessageIdentity[]=>documents.flatMap(d=>d.source&&d.metadata.chat&&d.metadata.messageId?
  [{chat:d.metadata.chat,messageId:d.metadata.messageId,...d.source}]:[]);
const matches=(c:Chunk,o:SearchOptions)=>(!o.authorId||c.metadata.authorId===o.authorId)&&
  (o.authorId||!o.author||c.metadata.author?.toLowerCase()===o.author.toLowerCase())&&(!o.chat||c.metadata.chat===o.chat);

export interface Store {
  enqueue(documents: Document[]): Promise<Job>;
  job(id: string): Promise<Job | undefined>;
  work(): Promise<void>;
  search(query: string, limit: number, options?:SearchOptions): Promise<Chunk[]>;
  authors(name:string,limit:number,chat?:string):Promise<Author[]>;
  recent(chat:string,limit:number,threadId?:string):Promise<Chunk[]>;
  related(id:string,limit:number):Promise<Chunk[]>;
  thread(chat:string,messageId:string,limit:number):Promise<Chunk[]>;
  attachIdentities(identities:MessageIdentity[]):Promise<void>;
  indexBatch(limit?:number):Promise<number>;
  retrievalStatus():Promise<RetrievalStatus>;
  recordUsage(event:UsageEvent):Promise<void>;
  usage():Promise<UsageSummary>;
  modelCallsSince(model:string,since:string):Promise<number>;
  activity(scope:ActivityWindow):Promise<ActivityRow[]>;
  fetch(id: string): Promise<Chunk | undefined>;
  stats(): Promise<{chunks:number;messages:number;chats:number}>;
  close(): Promise<void>;
}
export class MemoryStore implements Store {
  private jobs = new Map<string, Job & { documents: Document[] }>();
  private chunks = new Map<string, Chunk>();
  private identities=new Map<string,MessageIdentity>();
  private vectors=new Map<string,number[]|null>();
  private embeddingError:string|null=null;
  constructor(private embedder?:Embedder){}
  async attachIdentities(identities:MessageIdentity[]){for(const i of identities){const key=identityKey(i.chat,i.messageId);this.identities.set(key,{...this.identities.get(key),...i});}}
  private decorate(c:Chunk):Chunk{const i=this.identities.get(identityKey(c.metadata.chat,c.metadata.messageId));
    return i?{...c,metadata:{...c.metadata,...(i.authorId?{authorId:i.authorId}:{}),...(i.forwardedFrom?{forwardedFrom:i.forwardedFrom}:{})}}:c;}
  async indexBatch(limit=256){
    if(!this.embedder)return 0;const chunks=[...this.chunks.values()].filter(c=>!this.vectors.has(c.id)).slice(0,limit);if(!chunks.length)return 0;
    try{const values=await this.embedder.embed(chunks.map(c=>c.content));
      chunks.forEach((c,i)=>this.vectors.set(c.id,usableVector(values[i])?values[i]:null));this.embeddingError=null;return chunks.length;
    }catch{this.embeddingError='Embedding service unavailable';throw new Error('EMBEDDING_INDEX_FAILED');}
  }
  async retrievalStatus():Promise<RetrievalStatus>{return {mode:this.embedder?'hybrid':'keyword',model:this.embedder?.model||null,total:this.chunks.size,
    indexed:[...this.vectors.values()].filter(Boolean).length,skipped:[...this.vectors.values()].filter(v=>v===null).length,pending:this.embedder?this.chunks.size-this.vectors.size:0,
    identifiedMessages:[...this.identities.values()].filter(i=>i.authorId).length,error:this.embeddingError};}
  private usageEvents=new Map<string,UsageEvent>();
  async recordUsage(event:UsageEvent){this.usageEvents.set(event.id,event);}
  async modelCallsSince(model:string,since:string){
    return [...this.usageEvents.values()].filter(e=>e.model===model&&e.createdAt>=since).length;
  }
  async activity(s:ActivityWindow){
    const messages=new Map<string,Chunk>(),commands=new Set<string>();
    for(const raw of this.chunks.values()){
      const c=this.decorate(raw),m=c.metadata;
      if(m.chat!==s.chat||m.telegramChatId!==s.telegramChatId||m.authorId===s.botAuthorId||
        (s.threadId!==undefined&&(m.threadId||'0')!==s.threadId)||!m.date||m.date<s.start||m.date>=s.end||
        !/^[1-9]\d{0,14}$/.test(m.messageId)||Number(m.messageId)>=s.before)continue;
      if(c.content.trimStart().startsWith('/'))commands.add(m.messageId);
      messages.set(m.messageId,c);
    }
    const authors=new Map<string,ActivityRow>();
    for(const [id,{metadata:m}] of [...messages].sort(([a],[b])=>Number(a)-Number(b))){
      if(commands.has(id))continue;
      const name=m.author||'Участник',key=m.authorId||'name:'+name;
      authors.set(key,{name,messages:(authors.get(key)?.messages??0)+1});
    }
    return [...authors.values()].sort((a,b)=>b.messages-a.messages||a.name.localeCompare(b.name));
  }
  async usage(){return summarizeUsage([...this.usageEvents.values()]);}
  async enqueue(documents: Document[]) {
    const id=hash(canonical(documents.map(documentBase)));await this.attachIdentities(documentIdentities(documents));
    if (!this.jobs.has(id)) this.jobs.set(id,{id,status:'queued',attempts:0,documents});
    return this.job(id) as Promise<Job>;
  }
  async job(id:string) { const j=this.jobs.get(id); return j ? {id:j.id,status:j.status,attempts:j.attempts} : undefined; }
  async work() {
    for (const j of this.jobs.values()) if (j.status==='queued') {
      j.status='running'; j.attempts++;
      for (const c of chunkDocuments(j.documents)) this.chunks.set(c.id,c);
      j.status='done';
    }
  }
  async search(query:string,limit:number,options:SearchOptions={}) {
    if(options.mode==='semantic'&&!this.embedder)throw new Error('SEMANTIC_SEARCH_UNAVAILABLE');
    const lexical=await this.keywordSearch(query,Math.max(limit,40),options);
    if(!this.embedder||options.mode==='keyword'||!query.trim())return lexical.slice(0,limit);
    try{
      const [vector]=await this.embedder.embed([query]);this.embeddingError=null;
      if(!usableVector(vector))return options.mode==='semantic'?[]:lexical.slice(0,limit);
      const candidates=[...this.chunks.values()].map(c=>this.decorate(c)).filter(c=>matches(c,options)&&this.vectors.get(c.id));
      const norm=Math.hypot(...vector);
      const semantic=candidates.map(c=>{const v=this.vectors.get(c.id)!;return {c,score:v!.reduce((s,n,i)=>s+n*vector[i],0)/(Math.hypot(...v!)*norm)};})
        .sort((a,b)=>b.score-a.score||a.c.id.localeCompare(b.c.id)).slice(0,40).map(x=>x.c);
      const results=options.mode==='semantic'?semantic:reciprocalRankFusion([lexical,semantic],40);
      return results.slice(0,limit);
    }catch{this.embeddingError='Embedding service unavailable';if(options.mode==='semantic')throw new Error('SEMANTIC_SEARCH_UNAVAILABLE');return lexical.slice(0,limit);}
  }
  private async keywordSearch(query:string,limit:number,options:SearchOptions={}) {
    const terms=searchTerms(query);
    const browse=!query.trim()&&!!(options.author||options.authorId);
    return [...this.chunks.values()].map(c=>this.decorate(c)).filter(c=>matches(c,options))
      .map(c=>({c,score:terms.reduce((s,t)=>s+Number((c.title+' '+c.content).toLowerCase().includes(t)),0)}))
      .filter(x=>browse||x.score>0).sort((a,b)=>options.order&&options.order!=='relevance'?
        (a.c.metadata.date||'').localeCompare(b.c.metadata.date||'')*(options.order==='newest'?-1:1):b.score-a.score).slice(0,limit).map(x=>x.c);
  }
  async recent(chat:string,limit:number,threadId?:string){return [...this.chunks.values()].filter(c=>c.metadata.chat===chat&&
    (threadId===undefined||(c.metadata.threadId||'0')===threadId))
    .sort((a,b)=>(b.metadata.date||'').localeCompare(a.metadata.date||'')||b.id.localeCompare(a.id)).slice(0,limit).reverse().map(c=>this.decorate(c));}
  async authors(name:string,limit:number,scopeChat?:string){
    const groups=new Map<string,Author&{ids:Set<string>}>();
    for(const raw of this.chunks.values()){const c=this.decorate(raw);
      const {author,chat,date='',messageId}=c.metadata;if(!author||!chat||(scopeChat&&chat!==scopeChat)||!author.toLowerCase().includes(name.toLowerCase()))continue;
      const authorId=c.metadata.authorId||null;
      const key=JSON.stringify([authorId||author,chat]),group=groups.get(key)||{name:author,authorId,chat,chatTitle:c.title.split(' · ')[0],messages:0,firstDate:date,lastDate:date,example:c.content.slice(0,240),ids:new Set<string>()};
      group.ids.add(messageId||c.id);group.messages=group.ids.size;group.firstDate=group.firstDate<date?group.firstDate:date;group.lastDate=group.lastDate>date?group.lastDate:date;groups.set(key,group);
    }
    return [...groups.values()].sort((a,b)=>b.messages-a.messages||a.name.localeCompare(b.name)).slice(0,limit).map(({ids,...author})=>author);
  }
  async related(id:string,limit:number){
    const seed=await this.fetch(id);if(!seed?.metadata.chat||!seed.metadata.messageId)return [];
    const {chat,messageId,replyTo}=seed.metadata;
    return [...this.chunks.values()].map(c=>this.decorate(c)).filter(c=>c.metadata.chat===chat&&
      (c.metadata.messageId===messageId||(replyTo&&c.metadata.messageId===replyTo)||c.metadata.replyTo===messageId))
      .sort((a,b)=>(a.metadata.date||'').localeCompare(b.metadata.date||'')||a.id.localeCompare(b.id)).slice(0,limit);
  }
  async fetch(id:string) {const c=this.chunks.get(id);return c?this.decorate(c):undefined;}
  async thread(chat:string,messageId:string,limit:number){
    const chunks=[...this.chunks.values()].filter(c=>c.metadata.chat===chat),ids:string[]=[];let current=messageId;
    for(let depth=0;current&&depth<8&&!ids.includes(current);depth++){
      ids.push(current);current=chunks.find(c=>c.metadata.messageId===current)?.metadata.replyTo||'';
    }
    return chunks.filter(c=>ids.includes(c.metadata.messageId)||c.metadata.replyTo===messageId)
      .sort((a,b)=>{const rank=(c:Chunk)=>{const i=ids.indexOf(c.metadata.messageId);return i<0?8:i;};return rank(a)-rank(b)||(a.metadata.date||'').localeCompare(b.metadata.date||'')||a.id.localeCompare(b.id);})
      .slice(0,Math.min(16,Math.max(1,limit))).map(c=>this.decorate(c));
  }
  async stats(){
    const chats=new Set<string>(),messages=new Set<string>();
    for(const c of this.chunks.values())if(c.metadata.chat){chats.add(c.metadata.chat);messages.add(JSON.stringify([c.metadata.chat,c.metadata.messageId]));}
    return {chunks:this.chunks.size,messages:messages.size,chats:chats.size};
  }
  async close() {}
}
export class PostgresStore implements Store {
  private pool: pg.Pool;
  private embeddingError:string|null=null;
  private vectorIndexChecked=false;
  constructor(url:string,private embedder?:Embedder) {
    this.pool=new pg.Pool({connectionString:url,max:5});
    this.pool.on('error',()=>{console.error('PostgreSQL idle connection lost; pool will reconnect');});
  }
  async init() {
    for(const file of ['001-init.sql','002-russian-search.sql','003-message-context.sql','004-model-usage.sql','005-message-identities.sql',...(this.embedder?['006-embeddings.sql']:[]),'017-model-usage-context.sql'])await this.pool.query(await readFile(new URL('../db/'+file,import.meta.url),'utf8'));
  }
  async attachIdentities(identities:MessageIdentity[]){
    if(!identities.length)return;
    await this.pool.query(`INSERT INTO message_identities(chat,message_id,author_id,forwarded_from)
      SELECT chat,"messageId","authorId","forwardedFrom" FROM jsonb_to_recordset($1::jsonb) AS x(chat text,"messageId" text,"authorId" text,"forwardedFrom" text)
      ON CONFLICT(chat,message_id) DO UPDATE SET author_id=coalesce(excluded.author_id,message_identities.author_id),forwarded_from=coalesce(excluded.forwarded_from,message_identities.forwarded_from)`,[JSON.stringify(identities)]);
  }
  private async decorate(chunks:Chunk[]):Promise<Chunk[]>{
    if(!chunks.length)return chunks;
    const ids=chunks.filter(c=>c.metadata.chat&&c.metadata.messageId).map(c=>({chat:c.metadata.chat,messageId:c.metadata.messageId}));
    if(!ids.length)return chunks;
    const rows=(await this.pool.query(`SELECT i.* FROM message_identities i JOIN jsonb_to_recordset($1::jsonb) AS x(chat text,"messageId" text)
      ON i.chat=x.chat AND i.message_id=x."messageId"`,[JSON.stringify(ids)])).rows;
    const identities=new Map(rows.map(i=>[identityKey(i.chat,i.message_id),i]));
    return chunks.map(c=>{const i=identities.get(identityKey(c.metadata.chat,c.metadata.messageId));return i?{...c,metadata:{...c.metadata,
      ...(i.author_id?{authorId:i.author_id}:{}),...(i.forwarded_from?{forwardedFrom:i.forwarded_from}:{})}}:c;});
  }
  async indexBatch(limit=256){
    if(!this.embedder)return 0;
    const chunks=(await this.pool.query<Chunk>(`SELECT c.id,c.content FROM chunks c WHERE NOT EXISTS
      (SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id=c.id AND e.model=$1) ORDER BY c.id LIMIT $2`,[this.embedder.model,limit])).rows;
    if(!chunks.length){
      if(!this.vectorIndexChecked){
        // Build once after bulk backfill; the advisory lock prevents duplicate builders.
        const client=await this.pool.connect();try{
          const lock=(await client.query('SELECT pg_try_advisory_lock(810236) AS locked')).rows[0].locked;
          if(lock)try{await client.query("SET maintenance_work_mem='768MB'");await client.query('CREATE INDEX IF NOT EXISTS chunk_embeddings_hnsw ON chunk_embeddings USING hnsw(embedding vector_cosine_ops)');this.vectorIndexChecked=true;}
          finally{await client.query('RESET maintenance_work_mem');await client.query('SELECT pg_advisory_unlock(810236)');}
        }finally{client.release();}
      }return 0;
    }
    try{
      const vectors=await this.embedder.embed(chunks.map(c=>c.content));
      await this.pool.query(`INSERT INTO chunk_embeddings(chunk_id,model,embedding)
        SELECT id,$2,vector::vector FROM jsonb_to_recordset($1::jsonb) AS x(id text,vector text)
        ON CONFLICT(chunk_id,model) DO NOTHING`,[JSON.stringify(chunks.map((c,i)=>({id:c.id,vector:usableVector(vectors[i])?vectorLiteral(vectors[i]):null}))),this.embedder.model]);
      this.embeddingError=null;return chunks.length;
    }catch{this.embeddingError='Embedding service unavailable or indexing failed';throw new Error('EMBEDDING_INDEX_FAILED');}
  }
  async retrievalStatus():Promise<RetrievalStatus>{
    const total=(await this.pool.query('SELECT count(*)::int AS n FROM chunks')).rows[0].n;
    const identities=(await this.pool.query('SELECT count(*)::int AS n FROM message_identities WHERE author_id IS NOT NULL')).rows[0].n;
    const counts=this.embedder?(await this.pool.query(`SELECT count(*) FILTER(WHERE embedding IS NOT NULL)::int AS indexed,count(*) FILTER(WHERE embedding IS NULL)::int AS skipped FROM chunk_embeddings WHERE model=$1`,[this.embedder.model])).rows[0]:{indexed:0,skipped:0};
    return {mode:this.embedder?'hybrid':'keyword',model:this.embedder?.model||null,total,...counts,pending:this.embedder?total-counts.indexed-counts.skipped:0,identifiedMessages:identities,error:this.embeddingError};
  }
  async recordUsage(event:UsageEvent){
    const request=event.telegram;
    await this.pool.query(`INSERT INTO model_usage(id,created_at,provider,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,estimated_usd,
      telegram_bot_id,telegram_update_id,latency_ms,call_failed)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
      [event.id,event.createdAt,event.provider,event.model,event.inputTokens,event.outputTokens,event.cacheReadTokens,event.cacheWriteTokens,event.estimatedUsd,
        request?.botId??null,request?.updateId??null,request?.latencyMs??null,request?.failed??null]);
  }
  async modelCallsSince(model:string,since:string){
    return (await this.pool.query('SELECT count(*)::int AS calls FROM model_usage WHERE model=$1 AND created_at >= $2',[model,since])).rows[0].calls as number;
  }
  async activity(s:ActivityWindow){
    // Several chunks or overlapping imports can refer to the same Telegram message.
    const result=await this.pool.query<ActivityRow>(`WITH messages AS (
      SELECT metadata->>'messageId' AS mid,max(nullif(metadata->>'author','')) AS name,
        max(metadata->>'authorId') AS author_id
      FROM chunks WHERE metadata->>'chat'=$1 AND metadata->>'telegramChatId'=$2
        AND ($3::text IS NULL OR coalesce(metadata->>'threadId','0')=$3)
        AND metadata->>'date'>=$4 AND metadata->>'date'<$5
        AND CASE WHEN metadata->>'messageId' ~ '^[1-9][0-9]{0,14}$' THEN (metadata->>'messageId')::bigint END < $6
      GROUP BY metadata->>'messageId' HAVING NOT bool_or(content ~ '^[[:space:]]*/')
    )
    SELECT coalesce((array_agg(m.name ORDER BY m.mid::bigint DESC))[1],'Участник') AS name,count(*)::int AS messages
    FROM messages m LEFT JOIN message_identities i ON i.chat=$1 AND i.message_id=m.mid
    WHERE coalesce(i.author_id,m.author_id,'')<>$7
    GROUP BY coalesce(i.author_id,m.author_id,'name:'||coalesce(m.name,'Участник'))
    ORDER BY messages DESC,1`,[s.chat,s.telegramChatId,s.threadId??null,s.start,s.end,s.before,s.botAuthorId]);
    return result.rows;
  }
  async usage(){return (await this.pool.query<UsageSummary>(`SELECT count(*)::int AS calls,coalesce(sum(input_tokens),0)::float8 AS "inputTokens",
    coalesce(sum(output_tokens),0)::float8 AS "outputTokens",coalesce(sum(cache_read_tokens),0)::float8 AS "cacheReadTokens",coalesce(sum(cache_write_tokens),0)::float8 AS "cacheWriteTokens",
    coalesce(sum(estimated_usd),0)::float8 AS "estimatedUsd",count(*) FILTER(WHERE estimated_usd IS NULL)::int AS "unpricedCalls",
    count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL)::int AS "unmeteredCalls",min(created_at)::text AS since FROM model_usage`)).rows[0];}
  async enqueue(documents:Document[]) {
    const id=hash(canonical(documents.map(documentBase)));await this.attachIdentities(documentIdentities(documents));
    await this.pool.query('INSERT INTO jobs(id,input) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING',[id,JSON.stringify(documents)]);
    return (await this.job(id))!;
  }
  async job(id:string) { return (await this.pool.query<Job>('SELECT id,status,attempts,error FROM jobs WHERE id=$1',[id])).rows[0]; }
  async work() {
    const token=randomUUID();
    await this.pool.query("UPDATE jobs SET status='failed',error='Worker lease expired' WHERE status='running' AND lease_until<now() AND attempts>=3");
    // Atomic claim. A new lease token fences an expired worker from committing.
    const {rows}=await this.pool.query(`UPDATE jobs SET status='running', attempts=attempts+1,
      lease_until=now()+interval '60 seconds',lease_token=$1 WHERE id=(
      SELECT id FROM jobs WHERE (status='queued' AND available_at<=now()) OR
      (status='running' AND lease_until<now() AND attempts<3)
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,input,attempts`,[token]);
    const j=rows[0]; if(!j) return;
    const client=await this.pool.connect();
    try {
      const chunks=chunkDocuments(j.input);
      await client.query('BEGIN');
      const locked=await client.query('SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 FOR UPDATE',[j.id,token]);
      if(!locked.rowCount) {await client.query('ROLLBACK'); return;}
      // One bulk statement keeps chunk publication + job completion atomic.
      await client.query(`INSERT INTO chunks(id,title,content,metadata)
        SELECT id,title,content,metadata FROM jsonb_to_recordset($1::jsonb)
        AS x(id text,title text,content text,metadata jsonb) ON CONFLICT DO NOTHING`,[JSON.stringify(chunks)]);
      await client.query("UPDATE jobs SET status='done',input='[]'::jsonb,error=NULL,lease_until=NULL WHERE id=$1",[j.id]);
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK');
      await this.pool.query(`UPDATE jobs SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,
        error='Indexing failed',available_at=now()+interval '5 seconds',lease_until=NULL
        WHERE id=$1 AND lease_token=$2`,[j.id,token]);
      throw new Error('Indexing failed');
    } finally {client.release();}
  }
  async search(query:string,limit:number,options:SearchOptions={}) {
    if(options.mode==='semantic'&&!this.embedder)throw new Error('SEMANTIC_SEARCH_UNAVAILABLE');
    const lexical=options.mode==='semantic'?[]:await this.keywordSearch(query,Math.max(limit,40),options);
    if(!this.embedder||options.mode==='keyword'||!query.trim())return lexical.slice(0,limit);
    try{
      const [vector]=await this.embedder.embed([query]);this.embeddingError=null;
      if(!usableVector(vector))return options.mode==='semantic'?[]:lexical.slice(0,limit);
      const filtered=!!(options.authorId||options.author||options.chat);
      const select=`SELECT c.id,c.title,c.content,c.metadata,e.embedding FROM chunk_embeddings e JOIN chunks c ON c.id=e.chunk_id
        WHERE e.model=$1 AND e.embedding IS NOT NULL
        AND ($3::text IS NULL OR $5::text IS NOT NULL OR lower(c.metadata->>'author')=lower($3))
        AND ($4::text IS NULL OR c.metadata->>'chat'=$4)
        AND ($5::text IS NULL OR EXISTS(SELECT 1 FROM message_identities i WHERE i.chat=c.metadata->>'chat' AND i.message_id=c.metadata->>'messageId' AND i.author_id=$5))`;
      const sql=filtered?`WITH eligible AS MATERIALIZED (${select}) SELECT id,title,content,metadata FROM eligible ORDER BY embedding <=> $2::vector LIMIT 40`:
        `${select} ORDER BY e.embedding <=> $2::vector LIMIT 40`;
      const rows=(await this.pool.query<Chunk>(sql,[this.embedder.model,vectorLiteral(vector),options.author||null,options.chat||null,options.authorId||null])).rows;
      const semantic=await this.decorate(rows.map(({id,title,content,metadata})=>({id,title,content,metadata})));
      const results=options.mode==='semantic'?semantic:reciprocalRankFusion([lexical,semantic],40);
      return results.slice(0,limit);
    }catch{this.embeddingError='Embedding service unavailable or search failed';if(options.mode==='semantic')throw new Error('SEMANTIC_SEARCH_UNAVAILABLE');return lexical.slice(0,limit);}
  }
  private async keywordSearch(query:string,limit:number,options:SearchOptions={}) {
    const terms=searchTerms(query);
    const values=[options.author||null,options.chat||null,options.authorId||null];
    if(!terms.length){
      if(query.trim()||!(options.author||options.authorId))return [];
      return this.decorate((await this.pool.query<Chunk>(`SELECT id,title,content,metadata FROM chunks
        WHERE ($3::text IS NOT NULL OR lower(metadata->>'author')=lower($1)) AND ($2::text IS NULL OR metadata->>'chat'=$2)
        AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM message_identities i WHERE i.chat=metadata->>'chat' AND i.message_id=metadata->>'messageId' AND i.author_id=$3))
        ORDER BY metadata->>'date' ${options.order==='newest'?'DESC':'ASC'},id LIMIT $4`,[...values,limit])).rows);
    }
    const order=options.order==='oldest'?"metadata->>'date' ASC,":options.order==='newest'?"metadata->>'date' DESC,":'';
    return this.decorate((await this.pool.query<Chunk>(`WITH q AS (SELECT
      websearch_to_tsquery('simple',$1) AS loose_simple, websearch_to_tsquery('russian',$1) AS loose_ru,
      plainto_tsquery('simple',$2) AS all_simple, plainto_tsquery('russian',$2) AS all_ru)
      SELECT id,title,content,metadata FROM chunks CROSS JOIN q
      WHERE (search @@ q.loose_simple OR to_tsvector('russian',title || ' ' || content) @@ q.loose_ru)
        AND ($4::text IS NULL OR $6::text IS NOT NULL OR lower(metadata->>'author')=lower($4)) AND ($5::text IS NULL OR metadata->>'chat'=$5)
        AND ($6::text IS NULL OR EXISTS(SELECT 1 FROM message_identities i WHERE i.chat=metadata->>'chat' AND i.message_id=metadata->>'messageId' AND i.author_id=$6))
      ORDER BY ${order}(search @@ q.all_simple OR to_tsvector('russian',title || ' ' || content) @@ q.all_ru) DESC,
      greatest(ts_rank_cd(search,q.loose_simple,32),ts_rank_cd(to_tsvector('russian',title || ' ' || content),q.loose_ru,32)) DESC,
      id LIMIT $3`,[terms.join(' OR '),terms.join(' '),limit,...values])).rows);
  }
  async recent(chat:string,limit:number,threadId?:string){return this.decorate((await this.pool.query<Chunk>(`SELECT id,title,content,metadata FROM chunks
    WHERE metadata->>'chat'=$1 AND ($3::text IS NULL OR coalesce(metadata->>'threadId','0')=$3)
    ORDER BY metadata->>'date' DESC,id DESC LIMIT $2`,[chat,limit,threadId??null])).rows.reverse());}
  async authors(name:string,limit:number,scopeChat?:string){return (await this.pool.query<Author>(`SELECT
    (array_agg(c.metadata->>'author' ORDER BY c.metadata->>'date' DESC,c.id))[1] AS name,
    i.author_id AS "authorId",c.metadata->>'chat' AS chat,min(split_part(c.title,' · ',1)) AS "chatTitle",
    left((array_agg(c.content ORDER BY (i.forwarded_from IS NULL AND c.content ~* '(работаю|учусь|разработчик|университет|привет)') DESC,length(c.content) DESC,c.id))[1],240) AS example,
    count(DISTINCT c.metadata->>'messageId')::int AS messages,min(c.metadata->>'date') AS "firstDate",max(c.metadata->>'date') AS "lastDate"
    FROM chunks c LEFT JOIN message_identities i ON i.chat=c.metadata->>'chat' AND i.message_id=c.metadata->>'messageId'
    WHERE c.metadata ? 'chat' AND strpos(lower(c.metadata->>'author'),lower($1))>0 AND ($3::text IS NULL OR c.metadata->>'chat'=$3)
    GROUP BY i.author_id,c.metadata->>'chat',CASE WHEN i.author_id IS NULL THEN c.metadata->>'author' ELSE '' END
    ORDER BY messages DESC,name,chat LIMIT $2`,[name,limit,scopeChat||null])).rows;}
  async related(id:string,limit:number){
    const seed=await this.fetch(id);if(!seed?.metadata.chat||!seed.metadata.messageId)return [];
    return this.decorate((await this.pool.query<Chunk>(`SELECT id,title,content,metadata FROM chunks WHERE metadata->>'chat'=$1
      AND (metadata->>'messageId'=ANY($2::text[]) OR metadata->>'replyTo'=$3)
      ORDER BY metadata->>'date',id LIMIT $4`,[seed.metadata.chat,[seed.metadata.messageId,seed.metadata.replyTo].filter(Boolean),seed.metadata.messageId,limit])).rows);
  }
  async fetch(id:string) {return (await this.decorate((await this.pool.query<Chunk>('SELECT id,title,content,metadata FROM chunks WHERE id=$1',[id])).rows))[0];}
  async thread(chat:string,messageId:string,limit:number){
    const rows=(await this.pool.query<Chunk>(`WITH RECURSIVE ancestors(message_id,depth,path) AS (
      SELECT $2::text,0,ARRAY[$2::text]
      UNION ALL
      SELECT p.reply_to,a.depth+1,a.path||p.reply_to FROM ancestors a
      JOIN LATERAL (SELECT metadata->>'replyTo' AS reply_to FROM chunks
        WHERE metadata->>'chat'=$1 AND metadata->>'messageId'=a.message_id ORDER BY id LIMIT 1) p ON true
      WHERE a.depth<7 AND coalesce(p.reply_to,'')<>'' AND NOT p.reply_to=ANY(a.path)
    ) SELECT c.id,c.title,c.content,c.metadata FROM chunks c LEFT JOIN ancestors a ON a.message_id=c.metadata->>'messageId'
    WHERE c.metadata->>'chat'=$1 AND (a.message_id IS NOT NULL OR c.metadata->>'replyTo'=$2)
    ORDER BY coalesce(a.depth,8),c.metadata->>'date',c.id LIMIT $3`,[chat,messageId,Math.min(16,Math.max(1,limit))])).rows;
    return this.decorate(rows);
  }
  async stats(){return (await this.pool.query<{chunks:number;messages:number;chats:number}>(`SELECT count(*)::int AS chunks,
    count(DISTINCT (metadata->>'chat',metadata->>'messageId')) FILTER(WHERE metadata ? 'chat')::int AS messages,
    count(DISTINCT metadata->>'chat') FILTER(WHERE metadata ? 'chat')::int AS chats FROM chunks`)).rows[0];}
  async close(){await this.pool.end();}
}
