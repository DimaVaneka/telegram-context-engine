import type {SummaryInput} from './summary.js';
import {formatBotTime} from './reminders.js';

type ChangeKind='cancelled'|'rescheduled'|'unclear';
export type PlanChange={kind:ChangeKind;source:SummaryInput;clock?:string;at?:string;conflictsWith?:SummaryInput};

const stop=/^(?:врем|начал|начн|план|решил|соглас|догов|перен|поправ|отмен|отбой|состо|будет|сегодн|завтр|вчера|встрет|поиск|найти|найди|напомн|подскаж|уточн|ноябр|декабр|пятниц|понедель|вторник|сред|четвер)/u;
function terms(text:string){
  return new Set((text.toLowerCase().replace(/ё/g,'е').match(/[а-яa-z]{4,}/gu)??[])
    .filter(word=>!stop.test(word))
    .map(word=>word.replace(/(?:иями|ами|ями|ого|ему|ыми|ими|ией|иям|иях|ов|ей|ом|ям|ах|ия|ию|ии|ие|[аяуюыеиоь])$/u,'')));
}
export function mentionsPlan(text:string,anchor:string){
  const wanted=terms(anchor);
  return [...terms(text)].some(term=>wanted.has(term));
}

export function changeKind(text:string):ChangeKind|undefined{
  const value=text.toLowerCase().replace(/ё/g,'е');
  const cancellation=/(?:^|[^\p{L}])(?:отбой|отмен(?:или|ился|илась|илось|ились|ен[аоы]?|яем|яется|а)|не состоится)(?=[^\p{L}]|$)/u.test(value);
  const correction=/перенос(?:им|ится|ят| на)|перенес(?:ли|ена|ен[оы]?)|поправка|время изменили|в другое время|изменил[ио] время|время поменял|возобновили|все-таки состоится/u.test(value);
  if(!cancellation&&!correction)return;
  if(/\?|(?:^|\s)(?:если|возможно|может быть|предлагаю|пока не решили|не факт)(?=\s|[,.;])/u.test(value))return 'unclear';
  if(cancellation&&/(?:^|\s)не\s+отмен/u.test(value))return;
  if(correction&&updatedClock(value))return 'rescheduled';
  if(cancellation&&!correction)return 'cancelled';
  return 'unclear';
}

export function clocks(text:string){
  return [...new Set((text.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g)??[]).map(clock=>clock.padStart(5,'0')))];
}

function updatedClock(text:string){
  const replacement=text.match(/(?:^|\s)с\s+(?:[01]?\d|2[0-3]):[0-5]\d\s+на\s+((?:[01]?\d|2[0-3]):[0-5]\d)\b/u);
  if(replacement)return replacement[1].padStart(5,'0');
  const values=clocks(text);
  return values.length===1?values[0]:undefined;
}

export function planDate(source:SummaryInput){
  const dates=[...new Set(source.text.match(/\b\d{4}-\d{2}-\d{2}\b/g)??[])];
  if(dates.length){
    const replacement=source.text.match(/(?:^|\s)с\s+\d{4}-\d{2}-\d{2}\s+на\s+(\d{4}-\d{2}-\d{2})\b/u);
    return replacement?.[1]??(dates.length===1?dates[0]:undefined);
  }
  const relative=source.text.toLowerCase().match(/сегодня|послезавтра|завтра/g)??[];
  if(relative.length!==1)return;
  const at=Date.parse(source.date);
  if(!Number.isFinite(at))return;
  const days=relative[0]==='сегодня'?0:relative[0]==='завтра'?1:2;
  return formatBotTime(new Date(at+days*86400000)).slice(0,10);
}

const confirmed=/договорил|утвердил|утвержд[её]н|согласован|решил[ио]|состоится|встречаемся|начн[её]тся|по плану|запланирован/u;
export function confirmedStart(source:SummaryInput){
  if(!confirmed.test(source.text.toLowerCase())||changeKind(source.text)||
     /\?|(?:^|\s)(?:не|возможно|может быть|предлагаю|если)(?=\s)/iu.test(source.text))return;
  const date=planDate(source),times=clocks(source.text);
  if(date&&times.length===1)return date+' '+times[0];
}
export function splitReplacement(text:string){
  const clauses=text.split(/(?<=[.!?;])\s+/u);
  const cancel=clauses.findIndex(clause=>changeKind(clause)==='cancelled');
  if(cancel<0)return;
  const replacement=clauses.slice(cancel+1).find(clause=>confirmed.test(clause.toLowerCase())&&
    !clause.includes('?')&&!changeKind(clause));
  if(replacement)return {cancellation:clauses[cancel],replacement};
}
const dayMention=/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2})\b|сегодня|послезавтра|завтра|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|другой день/u;

export function latestPlanChange(messages:SummaryInput[],anchor:SummaryInput,anchorText=anchor.text):PlanChange|undefined{
  anchor=messages.find(source=>Number(source.messageId)<Number(anchor.messageId)&&
    confirmed.test(source.text.toLowerCase())&&clocks(source.text).length===1&&mentionsPlan(source.text,anchorText))??anchor;
  const linked=new Set([anchor.messageId]);
  let clock:string|undefined=clocks(anchor.text)[0];
  let date=planDate(anchor),change:PlanChange|undefined;
  let timedSource=anchor;
  let previous:SummaryInput|undefined;
  for(const source of messages){
    if(Number(source.messageId)<Number(anchor.messageId))continue;
    const self=source.messageId===anchor.messageId;
    const signal=changeKind(source.text);
    const alternatives=clocks(source.text);
    if(!self){
      const inReply=!!source.replyTo&&linked.has(source.replyTo);
      const samePlan=mentionsPlan(source.text,anchorText);
      const shortCorrection=!!signal&&terms(source.text).size===0&&!!previous&&linked.has(previous.messageId);
      previous=source;
      if(!inReply&&!samePlan&&!shortCorrection)continue;
      linked.add(source.messageId);
    }else previous=source;
    const nextClock=signal==='rescheduled'?updatedClock(source.text):alternatives.length===1?alternatives[0]:undefined;
    const nextDate=planDate(source);
    if(signal==='rescheduled'){
      // Inherit the existing day only when the correction supplies a time without a date.
      if(dayMention.test(source.text.toLowerCase())&&!nextDate){
        change={kind:'unclear',source};
      }else{
        const day=nextDate??date;
        change={kind:'rescheduled',source,clock:nextClock,at:day&&nextClock?day+' '+nextClock:undefined};
        clock=nextClock;
        date=day;
        timedSource=source;
      }
    }else if(signal){
      change={kind:signal,source};
    }else if(!self&&confirmed.test(source.text.toLowerCase())&&!source.text.includes('?')&&nextClock){
      if((clock&&nextClock!==clock)||(date&&nextDate&&date!==nextDate)){
        change={kind:'unclear',source,conflictsWith:timedSource};
      }
      clock=nextClock;
      date=nextDate??date;
      timedSource=source;
    }
  }
  return change;
}
