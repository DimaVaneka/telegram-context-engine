export const voteLabels={
  ok:'Всё верно',
  time:'Неверное время',
  missing:'Пропущено решение',
  stale:'Устаревший план',
  other:'Другая ошибка',
} as const;
export type SummaryVote=keyof typeof voteLabels;
export type SummarySample={
  group:string;thread:string;user:string;version:string;model:string|null;
  latencyMs:number;estimatedUsd:number|null;
};
export type SummaryFeedbackTarget={bot:string;update:number;group:string;message:number;user:string};
export type SummaryStats={
  delivered:number;votes:Partial<Record<SummaryVote,number>>;p50Ms:number|null;
  estimatedUsd:number;unpriced:number;
};

export function summaryKeyboard(update:number,showReasons=false){
  const button=(text:string,action:string)=>({text,callback_data:`summary:${update}:${action}`});
  return {inline_keyboard:showReasons?[
    [button(voteLabels.time,'time'),button(voteLabels.missing,'missing')],
    [button(voteLabels.stale,'stale'),button(voteLabels.other,'other')],
    [button('◀ Назад','back'),button('✅ Всё верно','ok')],
  ]:[[button('✅ Всё верно','ok'),button('❌ Есть ошибка','reasons')]]};
}

export function parseSummaryFeedback(data:string|undefined){
  const parsed=data?.match(/^summary:(\d{1,16}):(ok|time|missing|stale|other|reasons|back)$/);
  if(!parsed)return;
  const update=Number(parsed[1]);
  if(!Number.isSafeInteger(update))return;
  return {update,action:parsed[2] as SummaryVote|'reasons'|'back'};
}

export function formatSummaryStats(stats:SummaryStats){
  if(!stats.delivered)return 'Статистика итогов за 30 дней\nВ этой теме пока нет итогов с кнопками оценки.';
  const rated=Object.values(stats.votes).reduce((total,count)=>total+(count??0),0);
  const accepted=stats.votes.ok??0;
  const lines=[
    'Статистика итогов за 30 дней',
    `Отправлено — ${stats.delivered} · оценено — ${rated}`,
    rated?`Принято без замечаний — ${accepted} из ${rated} (${Math.round(100*accepted/rated)}% оценённых)`:'Оценок пока нет.',
  ];
  for(const [vote,label] of Object.entries(voteLabels)){
    const count=stats.votes[vote as SummaryVote]??0;
    if(vote!=='ok'&&count)lines.push(label+' — '+count);
  }
  if(stats.p50Ms!==null)lines.push('Медиана подготовки — '+(stats.p50Ms/1000).toFixed(2)+' с');
  if(stats.unpriced)lines.push('Оценка расходов API неполная. Без тарифа или данных — '+stats.unpriced);
  else lines.push('Оценка расходов API за все итоги — $'+stats.estimatedUsd.toFixed(5));
  return lines.join('\n');
}
