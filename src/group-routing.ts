import type {Store} from './store.js';
import type {ChatResponse} from './conversations.js';
import {summarizeUsage} from './usage.js';

export type GroupRequest={question:string;joke:boolean;help?:boolean;voice?:boolean;meme?:boolean;
  summary?:boolean;stats?:boolean;analysis?:boolean};
type Period='today'|'yesterday'|'week'|'all';
export type Route=
  | {kind:'stats';period:Period}
  | {kind:'summary';topic:string}
  | {kind:'chat'|'analysis'|'meme'|'stats-help'|'agent'};

export function agentIntent(q:string){
  const text=q.toLowerCase().replace(/ё/g,'е');
  const digest=/^еженедельный дайджест|(?:^|\s)(?:присылай|сделай|настрой|запланируй) (?:\S+ ){0,2}дайджест|кажд(?:ое|ый|ую|ые) .*(смешн|итог|лучш|прикол)/.test(text);
  const reminder=/(?:^|[\s,])(?:напомни(?:те|ть)?|напоминай|(?:поставь|создай|добавь) напоминание)(?:$|[\s,!?.])/.test(text);
  const forecast=/^погода(?: |$)|(?:какая|какую|как[ая]? будет|проверь|посмотри|покажи|какой прогноз) погод|прогноз погод|будет ли дождь|стоит ли .*шашлык/.test(text);
  const activity=/сравни.*(?:активност|количество сообщений)|кто .*активне[ей]/.test(text);
  return {digest,reminder,forecast,activity};
}

const periods:Record<string,Period>={
  'сегодня':'today','today':'today','вчера':'yesterday','yesterday':'yesterday',
  'неделя':'week','неделю':'week','7 дней':'week','week':'week','все':'all','все время':'all','all':'all'
};
function period(value:string){
  const key=value.replace(/^за /,'');
  return Object.hasOwn(periods,key)?periods[key]:undefined;
}
const normalize=(q:string)=>q.toLowerCase().replace(/ё/g,'е').replace(/\s+/g,' ').replace(/^[\s,!?]+|[\s.!?]+$/g,'');
const commandArgs=(q:string)=>q.replace(/^\S+\s*/,'').trim();

// Only classify the addressed request. Quoted history is never allowed to choose a model.
export function routeQuestion(request:GroupRequest):Route{
  const {question}=request;
  if(request.meme)return {kind:'meme'};
  if(request.joke)return {kind:'chat'};
  if(request.analysis)return {kind:'analysis'};
  if(request.summary)return {kind:'summary',topic:commandArgs(question)};
  if(request.stats){
    const args=normalize(commandArgs(question));
    const selected=args?period(args):'today';
    return selected?{kind:'stats',period:selected}:{kind:'stats-help'};
  }
  const q=normalize(question).replace(/^(?:скажи|покажи|подскажи)[, ]+/,'').replace(/ в (?:этом |нашем )?(?:чате|группе)(?= |$)/g,'');
  const stats=q.match(/^(?:кто (?:больше всех (?:писал|написал(?: сообщений)?)|(?:писал|написал) больше всех|написал больше всего сообщений|самый активный)|сколько (?:было |всего )?сообщений|статистика(?: чата| сообщений)?|топ (?:участников|по сообщениям)|кто был самым активным)(?: (.+))?$/)
    ?? q.match(/^кто (сегодня|вчера|за неделю|за 7 дней|за все время) (?:больше всех (?:писал|написал(?: сообщений)?)|(?:писал|написал) больше всех|написал больше всего сообщений|был самым активным)$/)
    ?? q.match(/^сколько (сегодня|вчера|за неделю|за 7 дней|за все время) (?:было )?сообщений$/);
  if(stats){
    const selected=stats[1]?period(stats[1]):'today';
    if(selected)return {kind:'stats',period:selected};
    if(/^(?:за |в |на |позавчера|в прошлом)/.test(stats[1]))return {kind:'stats-help'};
  }
  const summary=q.match(/^(?:о чем (?:мы )?договорились|что (?:мы )?решили|подведи итоги(?: обсуждения| переписки)?|какие (?:у нас )?договоренности)(?: (?:про |по теме |по поводу |насчет |по )(.+))?$/);
  if(summary)return {kind:'summary',topic:summary[1]??''};
  if(/^(?:пошути|придумай шутку|расскажи шутку|подколи|напиши мем)(?: |$)/.test(q))return {kind:'chat'};
  if(Object.values(agentIntent(question)).some(Boolean))return {kind:'agent'};
  if(/^(?:(?:можешь|давай|пожалуйста,?) )?(?:подробно )?(?:проанализируй|сравни|сопоставь|разбери подробно|сделай (?:подробный )?(?:анализ|разбор)|проследи)(?:[ ,:]|$)/.test(q)
    || /^(?:как|насколько) (?:изменил(?:ся|ась|ись|ось)|менял(?:ся|ась|ись|ось)|поменял(?:ся|ась|ись|ось)) /.test(q))
    return {kind:'analysis'};
  return {kind:'chat'};
}

// Calendar boundaries for this group's time zone (Minsk, UTC+03:00).
const day=86400000,offset=3*3600000;
export const minskMidnight=(now:number)=>Math.floor((now+offset)/day)*day-offset;
export type ActivityScope={chat:string;telegramChatId:string;threadId?:string;botAuthorId:string;before:number};
export type ActivityWindow=ActivityScope&{start:string;end:string};
export type ActivityRow={name:string;messages:number};
export const statsHelp='Используй /stats сегодня, /stats вчера, /stats неделя или /stats всё.';
const label={today:'сегодня',yesterday:'вчера',week:'за последние 7 дней',all:'за всё время'};
export async function activityAnswer(store:Store,scope:ActivityScope,period:Period,now:number):Promise<ChatResponse>{
  const today=minskMidnight(now);
  const start=period==='all'?0:period==='week'?today-6*day:period==='yesterday'?today-day:today;
  const end=period==='yesterday'?today:now+1000;
  const rows=await store.activity({...scope,start:new Date(start).toISOString(),end:new Date(end).toISOString()});
  const total=rows.reduce((n,r)=>n+r.messages,0);
  const top=rows.slice(0,10).map((row,i)=>(i+1)+'. '+row.name.replace(/\s+/g,' ').slice(0,64)+' — '+row.messages);
  const answer=['Активность '+label[period]+' · Минск',
    'Сохранено сообщений — '+total+' · авторов — '+rows.length,...top,
    'Без команд и ответов бота.'].join('\n');
  return {answer,citations:[],sources:[],retrieval:{method:'activity',period,modelCalled:false},usage:summarizeUsage([])};
}

export async function analysisModel(store:Store){
  const model=process.env.TELEGRAM_ANALYSIS_MODEL?.trim();
  const limit=Number(process.env.TELEGRAM_ANALYSIS_DAILY_LIMIT??5);
  if(!model||model===process.env.ANTHROPIC_MODEL?.trim()||!Number.isSafeInteger(limit)||limit<1)return {reason:'disabled'};
  // The Telegram poller is single-consumer. Use the durable ledger across restarts.
  if(await store.modelCallsSince(model,new Date(minskMidnight(Date.now())).toISOString())>=limit)return {reason:'daily_limit'};
  return {model,reason:'analysis'};
}
