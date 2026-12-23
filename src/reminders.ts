import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';

export type Owner={bot:string;group:string;thread:string;user:string};
export type Draft={kind:'once'|'digest';body:string;due:Date};
export type Reminder={id:string;group_id:string;thread_id:string;kind:Draft['kind'];body:string;
  due_at:Date;available_at:Date;status:string;attempts:number};
const ownerKeys=(o:Owner)=>[o.bot,o.group,o.thread,o.user];
const owned='bot_id=$1 AND group_id=$2 AND thread_id=$3 AND user_id=$4';
const valid="created_at>now()-interval '15 minutes' AND due_at>now()";
const botOffsetMs=3*60*60*1000;
const dayMs=24*60*60*1000;
const weekdays=['воскресенье','понедельник','вторник','среда','четверг','пятница','суббота'];
export const digestBody='Три забавные цитаты из сообщений за неделю. Каждые 7 дней до отмены.';

export function formatBotTime(date:Date){
  return new Date(date.getTime()+botOffsetMs).toISOString().slice(0,16).replace('T',' ');
}

export function botDayStart(now:number){
  return Math.floor((now+botOffsetMs)/dayMs)*dayMs-botOffsetMs;
}

export function nextDigestAt(args:string,now:number):Date|undefined{
  const parsed=args.trim().toLowerCase().match(/^(?:в\s+)?([а-я]+)\s+(?:в\s+)?([01]?\d|2[0-3]):([0-5]\d)$/u);
  if(!parsed)return;
  const [,day,hour,minute]=parsed;
  const weekday=weekdays.indexOf(day.replace(/^(сред|пятниц|суббот)у$/u,'$1а'));
  if(weekday<0)return;
  const local=new Date(now+botOffsetMs);
  const daysUntil=(weekday-local.getUTCDay()+7)%7;
  local.setUTCDate(local.getUTCDate()+daysUntil);
  const candidate=local.setUTCHours(Number(hour),Number(minute),0,0)-botOffsetMs;
  return new Date(candidate>now?candidate:candidate+7*dayMs);
}
export function describe(r:Reminder){
  return (r.kind==='digest'?'Еженедельный дайджест с ':'Напоминание на ')+formatBotTime(r.due_at)+' (UTC+3)\n'+r.body;
}
export function preview(r:Reminder){
  return 'Отправить в эту группу?\n'+describe(r)+'\n\nПодтвердить в течение 15 минут и до отправки\n/confirm '+r.id+'\nОтменить\n/cancel '+r.id;
}

export class ReminderBook {
  private db:pg.Pool;
  constructor(url:string){
    this.db=new pg.Pool({connectionString:url,max:3});
    this.db.on('error',()=>console.error('Reminder database unavailable'));
  }
  async init(){await this.db.query(await readFile(new URL('../db/012-reminders.sql',import.meta.url),'utf8'));}
  async close(){await this.db.end();}
  async draft(o:Owner,update:number,d:Draft){
    if(!d.body.trim()||d.body.length>400||!Number.isFinite(d.due.getTime())||d.due.getTime()<=Date.now()||
       d.due.getTime()>Date.now()+366*86400000)throw new Error('INVALID_DRAFT');
    const r=await this.db.query<Reminder>(`INSERT INTO telegram_reminders
      (bot_id,group_id,thread_id,user_id,update_id,id,kind,body,due_at,available_at,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,'draft')
      ON CONFLICT(bot_id,update_id) DO UPDATE SET id=telegram_reminders.id
      WHERE telegram_reminders.group_id=$2 AND telegram_reminders.thread_id=$3 AND telegram_reminders.user_id=$4
      RETURNING *`,[...ownerKeys(o),update,randomBytes(5).toString('hex'),d.kind,d.body,d.due]);
    if(!r.rows[0])throw new Error('DRAFT_CONFLICT');
    return r.rows[0];
  }
  async command(o:Owner,action:'confirm'|'cancel'|'reminders',id:string){
    if(action==='reminders'){
      const rows=(await this.db.query<Reminder>(`SELECT * FROM telegram_reminders WHERE ${owned}
        AND (status IN ('scheduled','sending') OR (status='draft' AND ${valid}) OR
          (status IN ('failed','uncertain','expired') AND changed_at>now()-interval '7 days'))
        ORDER BY (status IN ('scheduled','draft','sending')) DESC, due_at DESC LIMIT 10`,ownerKeys(o))).rows;
      const state:Record<string,string>={scheduled:'Запланировано',draft:'Черновик',sending:'Отправляется',
        failed:'Ошибка отправки',uncertain:'Доставка не подтверждена',expired:'Срок истёк'};
      return rows.map(r=>{
        const body=r.body.length>210?r.body.slice(0,210)+'…':r.body;
        const commands=r.status==='draft'?'/confirm '+r.id+' · /cancel '+r.id:r.status==='scheduled'?'/cancel '+r.id:'';
        return [state[r.status],describe({...r,body}),commands].filter(Boolean).join('\n');
      }).join('\n\n')||'У тебя здесь нет активных напоминаний.';
    }
    if(!/^[a-f0-9]{10}$/.test(id))return 'Укажи код после /'+action+'. Посмотреть коды можно через /reminders.';
    const confirm=action==='confirm';
    try{
      const r=await this.db.query<Reminder>(`UPDATE telegram_reminders SET status=$6,changed_at=now()
        WHERE ${owned} AND id=$5 AND ${confirm?
          `((status='draft' AND ${valid} AND (SELECT count(*) FROM telegram_reminders WHERE ${owned} AND status IN ('scheduled','sending'))<10) OR status='scheduled')`:
          "status IN ('draft','scheduled','cancelled')"} RETURNING *`,[...ownerKeys(o),id,confirm?'scheduled':'cancelled']);
      if(!r.rows[0])return 'Не удалось изменить задачу. Проверь код и срок через /reminders. Лимит — 10 активных задач на человека в этой теме.';
      return confirm?'Запланировано ✅\n'+describe(r.rows[0])+'\n/cancel '+id:'Отменено ✅';
    }catch(error){
      if((error as {code?:string}).code==='23505')return 'В этой теме уже есть еженедельный дайджест.';
      throw error;
    }
  }
  async pending(bot:string,groups:string[]){
    await this.db.query(`UPDATE telegram_reminders SET status=CASE WHEN status='sending' THEN 'uncertain' ELSE 'expired' END,changed_at=now()
      WHERE bot_id=$1 AND ((status='draft' AND NOT (${valid})) OR
        (status='sending' AND changed_at<now()-interval '5 minutes') OR
        (status='scheduled' AND kind='once' AND due_at<now()-interval '1 hour'))`,[bot]);
    return (await this.db.query<Pick<Reminder,'id'|'available_at'>>(`SELECT id,available_at FROM telegram_reminders
      WHERE bot_id=$1 AND group_id=ANY($2::text[]) AND status='scheduled' AND available_at<now()+interval '1 day'
      ORDER BY available_at LIMIT 500`,[bot,groups])).rows;
  }
  async claim(bot:string,groups:string[],id:string,when:Date){
    return (await this.db.query<Reminder>(`UPDATE telegram_reminders SET status='sending',changed_at=now(),attempts=attempts+1
      WHERE id=$1 AND bot_id=$2 AND group_id=ANY($3::text[]) AND status='scheduled' AND available_at=$4
      AND available_at<=now() AND (kind='digest' OR due_at>=now()-interval '1 hour') RETURNING *`,[id,bot,groups,when])).rows[0];
  }
  async finish(r:Reminder,result:'sent'|'failed'|'uncertain'|'retry',wait=5){
    const repeat=r.kind==='digest'&&result==='sent';
    const retry=result==='retry'&&r.attempts<4;
    let next=r.due_at.getTime();
    if(repeat){do{next+=7*86400000;}while(next<=Date.now());}
    const status=repeat||retry?'scheduled':result==='retry'?'failed':result;
    await this.db.query(`UPDATE telegram_reminders SET status=$3,due_at=$4,available_at=$5,
      attempts=$6,changed_at=now() WHERE id=$1 AND status='sending' AND available_at=$2`,
      [r.id,r.available_at,status,new Date(next),new Date(retry?Date.now()+wait*1000:next),repeat?0:r.attempts]);
  }
}
