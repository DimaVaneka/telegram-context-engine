import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import type {TelegramUpdate} from './telegram.js';
import {withServingAttempt,type ServingAttemptMetrics} from './telegram-serving-metrics.js';

export type InboxKind='fast'|'ai';
export type InboxItem={lane:string;scope:string;kind:InboxKind|'archive';payload:TelegramUpdate};
export type InboxClaim={
  updateId:number;token:string;acceptedAt:Date;attempts:number;payload:TelegramUpdate;
};
type Outcome={status:'done'|'failed'}|{status:'retry';at:number;deferred?:boolean};
const leaseMs=45000;
const maxAttempts=4;

export class PostgresTelegramInbox {
  private db:pg.Pool;
  constructor(url:string){
    this.db=new pg.Pool({connectionString:url,max:5});
    this.db.on('error',()=>console.error('Telegram inbox database unavailable'));
  }
  async init(){
    for(const file of ['014-telegram-inbox.sql','015-telegram-inbox-metrics.sql']){
      await this.db.query(await readFile(new URL('../db/'+file,import.meta.url),'utf8'));
    }
  }
  async close(){await this.db.end();}
  async accept(bot:string,items:InboxItem[],nextOffset:number){
    const records=items.map(({lane,scope,kind,payload})=>({id:payload.update_id,lane,scope,kind,payload}));
    await this.db.query(`WITH accepted AS (
      INSERT INTO telegram_bot_inbox (bot_id,update_id,lane,scope,kind,payload)
      SELECT $1,id,lane,scope,kind,payload FROM jsonb_to_recordset($2::jsonb) AS u(id bigint,lane text,scope text,kind text,payload jsonb)
      ON CONFLICT DO NOTHING
    ) INSERT INTO telegram_bot_offsets(bot_id,next_offset) VALUES($1,$3)
    ON CONFLICT(bot_id) DO UPDATE SET next_offset=greatest(telegram_bot_offsets.next_offset,excluded.next_offset)`,
    [bot,JSON.stringify(records),nextOffset]);
  }
  async claim(bot:string,kind:InboxKind){
    return (await this.db.query<InboxClaim>(`WITH candidate AS (
      SELECT job.update_id FROM telegram_bot_inbox job
      WHERE job.bot_id=$1 AND (job.kind=$2 OR ($2='fast' AND job.kind='archive'))
      AND ((job.status='queued' AND job.available_at<=now()) OR (job.status='running' AND job.lease_until<=now()))
      AND NOT EXISTS (
        SELECT 1 FROM telegram_bot_inbox earlier
        WHERE earlier.bot_id=job.bot_id AND earlier.lane=job.lane AND earlier.update_id<job.update_id
          AND earlier.status IN ('queued','running')
      )
      AND (job.kind<>'ai' OR NOT EXISTS (
        SELECT 1 FROM telegram_bot_inbox earlier
        WHERE earlier.bot_id=job.bot_id AND earlier.scope=job.scope AND earlier.update_id<job.update_id
          AND earlier.kind='archive' AND earlier.status IN ('queued','running')
      ))
      ORDER BY job.update_id FOR UPDATE OF job SKIP LOCKED LIMIT 1
    )
    UPDATE telegram_bot_inbox job SET status='running',attempts=job.attempts+1,claim_token=$3,
      first_claimed_at=CASE WHEN job.kind='ai' THEN coalesce(job.first_claimed_at,now()) END,
      lease_until=now()+$4::double precision*interval '1 millisecond'
    FROM candidate WHERE job.bot_id=$1 AND job.update_id=candidate.update_id
    RETURNING job.update_id::float8 AS "updateId",job.claim_token AS token,job.accepted_at AS "acceptedAt",job.attempts,job.payload`,
    [bot,kind,randomUUID(),leaseMs])).rows[0];
  }
  async renew(bot:string,claim:InboxClaim){
    return !!(await this.db.query(`UPDATE telegram_bot_inbox SET lease_until=now()+$4::double precision*interval '1 millisecond'
      WHERE bot_id=$1 AND update_id=$2 AND claim_token=$3 AND status='running' AND lease_until>now()`,
      [bot,claim.updateId,claim.token,leaseMs])).rowCount;
  }
  async finish(bot:string,claim:InboxClaim,outcome:Outcome,metrics?:ServingAttemptMetrics){
    const retry=outcome.status==='retry';
    const changes=retry?[new Date(outcome.at),outcome.deferred?1:0]:[null,0];
    return !!(await this.db.query(`UPDATE telegram_bot_inbox SET status=$4,claim_token=NULL,lease_until=NULL,
      available_at=coalesce($5::timestamptz,available_at),attempts=attempts-$6,
      payload=CASE WHEN $4='queued' THEN payload END,finished_at=CASE WHEN $4<>'queued' THEN now() END,
      retrieval_ms=CASE WHEN $7::bigint IS NULL THEN retrieval_ms ELSE coalesce(retrieval_ms,0)+$7 END,
      delivery_ms=CASE WHEN $8::bigint IS NULL THEN delivery_ms ELSE coalesce(delivery_ms,0)+$8 END,
      delivery_attempts=delivery_attempts+$9,delivery_retries=delivery_retries+$10,
      generation_failed=generation_failed OR $11
      WHERE bot_id=$1 AND update_id=$2 AND claim_token=$3 AND status='running' AND lease_until>now()`,
      [bot,claim.updateId,claim.token,retry?'queued':outcome.status,...changes,metrics?.retrievalMs??null,
        metrics?.deliveryMs??null,metrics?.deliveryAttempts??0,metrics?.deliveryRetries??0,metrics?.generationFailed??false])).rowCount;
  }
}

export class InboxRetryAt extends Error {
  constructor(readonly at:number,readonly deferred=false){super(deferred?'TELEGRAM_TURN_PENDING':'TELEGRAM_RETRY_AT');}
}
export class InboxTerminal extends Error {
  constructor(){super('TELEGRAM_DELIVERY_FINISHED_WITH_ERROR');}
}

export async function runInboxWorker(options:{
  inbox:Pick<PostgresTelegramInbox,'claim'|'renew'|'finish'>;bot:string;kind:InboxKind;
  stop:AbortSignal;lost:AbortSignal;
  process:(update:TelegramUpdate,signal:AbortSignal)=>Promise<void>;log:(message:string)=>void;
  idleMs?:number;
}){
  const {inbox,bot,kind,stop,lost,process,log}=options;
  while(!stop.aborted){
    try{
      const claim=await inbox.claim(bot,kind);
      if(!claim){
        await delay(options.idleMs??250,undefined,{signal:stop}).catch(()=>{});
        continue;
      }
      const started=Date.now();
      const revoked=new AbortController();
      const signal=AbortSignal.any([lost,revoked.signal]);
      let renewing:Promise<void>|undefined;
      const timer=setInterval(()=>{
        renewing??=inbox.renew(bot,claim).then(owned=>{
          if(!owned)revoked.abort();
        }).catch(()=>revoked.abort()).finally(()=>{renewing=undefined;});
      },10000);
      let outcome:Outcome={status:'done'};
      const metrics:ServingAttemptMetrics={deliveryAttempts:0,deliveryRetries:0,generationFailed:false};
      try{
        if(claim.attempts>maxAttempts)throw new InboxTerminal();
        signal.throwIfAborted();
        const handle=()=>process(claim.payload,signal);
        if(kind==='ai')await withServingAttempt({botId:bot,updateId:claim.updateId},metrics,handle);
        else await handle();
      }catch(error){
        if(error instanceof InboxRetryAt&&error.deferred)outcome={status:'retry',at:error.at,deferred:true};
        else if(error instanceof InboxTerminal||claim.attempts>=maxAttempts)outcome={status:'failed'};
        else outcome={status:'retry',at:error instanceof InboxRetryAt?error.at:Date.now()+1000*2**claim.attempts};
      }finally{
        clearInterval(timer);
        await renewing;
      }
      if(signal.aborted||!await inbox.finish(bot,claim,outcome,metrics)){
        log('Telegram inbox lease lost');
        continue;
      }
      if(kind==='ai'||outcome.status!=='done')log(JSON.stringify({
        event:'telegram_inbox',kind,outcome:outcome.status,attempt:claim.attempts,
        queueMs:Math.max(0,started-claim.acceptedAt.getTime()),processingMs:Date.now()-started
      }));
    }catch{
      if(!stop.aborted)log('Telegram inbox unavailable, will retry');
      await delay(1000,undefined,{signal:stop}).catch(()=>{});
    }
  }
}
