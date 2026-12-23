import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import type {SummaryFeedbackTarget,SummarySample,SummaryStats,SummaryVote} from './summary-feedback.js';
export type VoiceMode='auto'|'on'|'off';
export type Delivery={text:string;status:'ready'|'sending'|'sent';voice?:Uint8Array|null;photo?:Uint8Array|null;rateable?:boolean};
export interface TelegramState {
  acquire(bot:string,onLost:()=>void):Promise<void>;
  offset(bot:string):Promise<number>;checkpoint(bot:string,next:number):Promise<void>;
  dialog(bot:string,group:string,thread:string,user:string,create:()=>Promise<{id:string}>):Promise<string>;
  delivery(bot:string,update:number):Promise<Delivery|undefined>;
  prepare(bot:string,update:number,text:string,voice?:Uint8Array,photo?:Uint8Array,sample?:SummarySample):Promise<void>;
  voiceMode(bot:string,group:string,thread:string,user:string):Promise<VoiceMode>;
  setVoiceMode(bot:string,group:string,thread:string,user:string,mode:VoiceMode):Promise<void>;
  transcript(bot:string,group:string,message:string):Promise<string|undefined>;
  saveTranscript(bot:string,group:string,message:string,text:string):Promise<void>;
  claim(bot:string,update:number):Promise<boolean>;sent(bot:string,update:number,messageId?:number):Promise<void>;retry(bot:string,update:number):Promise<void>;
  canRateSummary(target:SummaryFeedbackTarget):Promise<boolean>;
  rateSummary(target:SummaryFeedbackTarget,vote:SummaryVote,voteUpdate:number):Promise<boolean>;
  summaryStats(bot:string,group:string,thread:string,since:Date):Promise<SummaryStats>;
  close():Promise<void>;
}
type MemorySample=SummarySample&{bot:string;message?:number;deliveredAt?:Date;vote?:SummaryVote;voteUpdate?:number};
export class MemoryTelegramState implements TelegramState {
  private offsets=new Map<string,number>();private dialogs=new Map<string,string>();private deliveries=new Map<string,Delivery>();
  private modes=new Map<string,VoiceMode>();private transcripts=new Map<string,string>();
  private feedback=new Map<string,MemorySample>();
  async acquire(_bot:string,_onLost:()=>void){}
  async offset(bot:string){return this.offsets.get(bot)||0;}
  async checkpoint(bot:string,next:number){this.offsets.set(bot,Math.max(next,this.offsets.get(bot)||0));}
  async dialog(bot:string,group:string,thread:string,user:string,create:()=>Promise<{id:string}>){const key=JSON.stringify([bot,group,thread,user]);let id=this.dialogs.get(key);if(!id){id=(await create()).id;this.dialogs.set(key,id);}return id;}
  async delivery(bot:string,update:number){return this.deliveries.get(bot+':'+update);}
  async prepare(bot:string,update:number,text:string,voice?:Uint8Array,photo?:Uint8Array,sample?:SummarySample){
    const key=bot+':'+update;
    if(this.deliveries.has(key))return;
    this.deliveries.set(key,{text,status:'ready',voice,photo,rateable:!!sample});
    if(sample)this.feedback.set(key,{...sample,bot});
  }
  async voiceMode(bot:string,group:string,thread:string,user:string){return this.modes.get(JSON.stringify([bot,group,thread,user]))||'auto';}
  async setVoiceMode(bot:string,group:string,thread:string,user:string,mode:VoiceMode){this.modes.set(JSON.stringify([bot,group,thread,user]),mode);}
  async transcript(bot:string,group:string,message:string){return this.transcripts.get(JSON.stringify([bot,group,message]));}
  async saveTranscript(bot:string,group:string,message:string,text:string){this.transcripts.set(JSON.stringify([bot,group,message]),text);}
  async claim(bot:string,update:number){const d=await this.delivery(bot,update);if(d?.status!=='ready')return false;d.status='sending';return true;}
  async sent(bot:string,update:number,messageId?:number){
    const d=await this.delivery(bot,update);if(d){d.status='sent';d.voice=undefined;d.photo=undefined;}
    const sample=this.feedback.get(bot+':'+update);
    if(sample&&messageId!==undefined&&sample.message===undefined){sample.message=messageId;sample.deliveredAt=new Date();}
  }
  private findSample(t:SummaryFeedbackTarget){
    const sample=this.feedback.get(t.bot+':'+t.update);
    return sample&&sample.message===t.message&&sample.group===t.group&&sample.user===t.user?sample:undefined;
  }
  async canRateSummary(t:SummaryFeedbackTarget){return !!this.findSample(t);}
  async rateSummary(t:SummaryFeedbackTarget,vote:SummaryVote,voteUpdate:number){
    const sample=this.findSample(t);
    if(!sample||voteUpdate<(sample.voteUpdate??0))return false;
    sample.vote=vote;sample.voteUpdate=voteUpdate;
    return true;
  }
  async summaryStats(bot:string,group:string,thread:string,since:Date):Promise<SummaryStats>{
    const rows=[...this.feedback.values()].filter(r=>r.bot===bot&&r.group===group&&r.thread===thread&&
      r.deliveredAt!==undefined&&r.deliveredAt>=since);
    const votes:SummaryStats['votes']={};
    for(const row of rows)if(row.vote)votes[row.vote]=(votes[row.vote]??0)+1;
    const durations=rows.map(row=>row.latencyMs).sort((a,b)=>a-b);
    const p50Ms=rows.length?Math.round((durations[Math.floor((rows.length-1)/2)]+durations[Math.floor(rows.length/2)])/2):null;
    return {delivered:rows.length,votes,p50Ms,estimatedUsd:rows.reduce((total,row)=>total+(row.estimatedUsd??0),0),
      unpriced:rows.filter(row=>row.estimatedUsd===null).length};
  }
  async retry(bot:string,update:number){const d=await this.delivery(bot,update);if(d?.status==='sending')d.status='ready';}
  async close(){}
}
export class PostgresTelegramState implements TelegramState {
  private pool:pg.Pool;private lock?:pg.PoolClient;
  constructor(url:string){this.pool=new pg.Pool({connectionString:url,max:3});this.pool.on('error',()=>console.error('Telegram state database unavailable'));}
  async init(){for(const file of ['008-telegram.sql','010-telegram-speech.sql','011-telegram-memes.sql','013-summary-feedback.sql','016-telegram-delivery-metrics.sql'])await this.pool.query(await readFile(new URL('../db/'+file,import.meta.url),'utf8'));}
  async acquire(bot:string,onLost:()=>void){this.lock=await this.pool.connect();this.lock.on('error',onLost);
    const key=createHash('sha256').update('knowledge-telegram:'+bot).digest().readBigInt64BE();
    const r=await this.lock.query('SELECT pg_try_advisory_lock($1::bigint) AS locked',[key.toString()]);if(!r.rows[0].locked){this.lock.release();this.lock=undefined;throw new Error('TELEGRAM_ALREADY_RUNNING');}}
  async offset(bot:string){const r=await this.pool.query('SELECT next_offset FROM telegram_bot_offsets WHERE bot_id=$1',[bot]);return Number(r.rows[0]?.next_offset||0);}
  async checkpoint(bot:string,next:number){await this.pool.query('INSERT INTO telegram_bot_offsets(bot_id,next_offset) VALUES($1,$2) ON CONFLICT(bot_id) DO UPDATE SET next_offset=greatest(telegram_bot_offsets.next_offset,excluded.next_offset)',[bot,next]);}
  async dialog(bot:string,group:string,thread:string,user:string,_create:()=>Promise<{id:string}>){const c=await this.pool.connect();try{await c.query('BEGIN');
    const old=await c.query('SELECT conversation_id FROM telegram_bot_dialogs WHERE bot_id=$1 AND group_id=$2 AND thread_id=$3 AND user_id=$4',[bot,group,thread,user]);if(old.rowCount){await c.query('COMMIT');return old.rows[0].conversation_id as string;}
    const id=randomUUID();await c.query("INSERT INTO conversations(id,title) VALUES($1,'Telegram · новый диалог')",[id]);
    await c.query('INSERT INTO telegram_bot_dialogs(bot_id,group_id,thread_id,user_id,conversation_id) VALUES($1,$2,$3,$4,$5)',[bot,group,thread,user,id]);await c.query('COMMIT');return id;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
  async delivery(bot:string,update:number){
    return (await this.pool.query<Delivery>(`SELECT d.text,d.status,d.voice,d.photo,(f.update_id IS NOT NULL) AS rateable
      FROM telegram_bot_deliveries d LEFT JOIN telegram_summary_feedback f USING(bot_id,update_id)
      WHERE d.bot_id=$1 AND d.update_id=$2`,[bot,update])).rows[0];
  }
  async prepare(bot:string,update:number,text:string,voice?:Uint8Array,photo?:Uint8Array,sample?:SummarySample){
    const parameters=[bot,update,text,voice?Buffer.from(voice):null,photo?Buffer.from(photo):null];
    const insert="INSERT INTO telegram_bot_deliveries(bot_id,update_id,text,status,voice,photo) VALUES($1,$2,$3,'ready',$4,$5) ON CONFLICT DO NOTHING";
    if(!sample){await this.pool.query(insert,parameters);return;}
    await this.pool.query(`WITH prepared AS (${insert} RETURNING bot_id,update_id)
      INSERT INTO telegram_summary_feedback(bot_id,update_id,group_id,thread_id,user_id,summary_version,model,latency_ms,estimated_usd)
      SELECT bot_id,update_id,$6,$7,$8,$9,$10,$11,$12 FROM prepared`,
      [...parameters,sample.group,sample.thread,sample.user,sample.version,sample.model,sample.latencyMs,sample.estimatedUsd]);
  }
  async voiceMode(bot:string,group:string,thread:string,user:string):Promise<VoiceMode>{return (await this.pool.query("SELECT voice_mode FROM telegram_bot_preferences WHERE bot_id=$1 AND group_id=$2 AND thread_id=$3 AND user_id=$4",[bot,group,thread,user])).rows[0]?.voice_mode||'auto';}
  async setVoiceMode(bot:string,group:string,thread:string,user:string,mode:VoiceMode){await this.pool.query(`INSERT INTO telegram_bot_preferences(bot_id,group_id,thread_id,user_id,voice_mode) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(bot_id,group_id,thread_id,user_id) DO UPDATE SET voice_mode=excluded.voice_mode`,[bot,group,thread,user,mode]);}
  async transcript(bot:string,group:string,message:string){return (await this.pool.query('SELECT text FROM telegram_voice_transcripts WHERE bot_id=$1 AND group_id=$2 AND message_id=$3',[bot,group,message])).rows[0]?.text as string|undefined;}
  async saveTranscript(bot:string,group:string,message:string,text:string){await this.pool.query('INSERT INTO telegram_voice_transcripts(bot_id,group_id,message_id,text) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[bot,group,message,text]);}
  async claim(bot:string,update:number){return !!(await this.pool.query("UPDATE telegram_bot_deliveries SET status='sending' WHERE bot_id=$1 AND update_id=$2 AND status='ready' RETURNING update_id",[bot,update])).rowCount;}
  async sent(bot:string,update:number,messageId?:number){
    await this.pool.query(`WITH sent AS (UPDATE telegram_bot_deliveries SET status='sent',voice=NULL,photo=NULL,sent_at=coalesce(sent_at,now())
      WHERE bot_id=$1 AND update_id=$2 RETURNING bot_id,update_id)
      UPDATE telegram_summary_feedback f SET message_id=$3,delivered_at=now()
      FROM sent WHERE f.bot_id=sent.bot_id AND f.update_id=sent.update_id AND f.message_id IS NULL AND $3::bigint IS NOT NULL`,
      [bot,update,messageId??null]);
  }
  async canRateSummary(t:SummaryFeedbackTarget){
    const result=await this.pool.query(`SELECT 1 FROM telegram_summary_feedback
      WHERE bot_id=$1 AND update_id=$2 AND group_id=$3 AND message_id=$4 AND user_id=$5`,
      [t.bot,t.update,t.group,t.message,t.user]);
    return !!result.rowCount;
  }
  async rateSummary(t:SummaryFeedbackTarget,vote:SummaryVote,voteUpdate:number){
    const result=await this.pool.query(`UPDATE telegram_summary_feedback SET vote=$6,vote_update_id=$7
      WHERE bot_id=$1 AND update_id=$2 AND group_id=$3 AND message_id=$4 AND user_id=$5
      AND (vote_update_id IS NULL OR vote_update_id<=$7)`,[t.bot,t.update,t.group,t.message,t.user,vote,voteUpdate]);
    return !!result.rowCount;
  }
  async summaryStats(bot:string,group:string,thread:string,since:Date){
    return (await this.pool.query<SummaryStats>(`WITH samples AS (
        SELECT vote,latency_ms,estimated_usd FROM telegram_summary_feedback
        WHERE bot_id=$1 AND group_id=$2 AND thread_id=$3 AND delivered_at >= $4
      ), categories AS (SELECT vote,count(*)::int AS n FROM samples WHERE vote IS NOT NULL GROUP BY vote)
      SELECT count(*)::int AS delivered,coalesce((SELECT jsonb_object_agg(vote,n) FROM categories),'{}') AS votes,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms))::int AS "p50Ms",
        coalesce(sum(estimated_usd),0)::float8 AS "estimatedUsd",count(*) FILTER(WHERE estimated_usd IS NULL)::int AS unpriced
      FROM samples`,[bot,group,thread,since])).rows[0];
  }
  async retry(bot:string,update:number){await this.pool.query("UPDATE telegram_bot_deliveries SET status='ready' WHERE bot_id=$1 AND update_id=$2 AND status='sending'",[bot,update]);}
  async close(){if(this.lock){this.lock.release(true);this.lock=undefined;}await this.pool.end();}
}
