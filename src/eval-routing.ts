import {mkdir,writeFile} from 'node:fs/promises';
import {GroupChat} from './group-chat.js';
import {MemoryConversations} from './conversations.js';
import {MemoryTelegramState} from './telegram-state.js';
import {MemoryStore,PostgresStore} from './store.js';
import {TelegramGroupBot,telegramDocument,type TelegramMessage} from './telegram.js';
import {summarizeUsage,type UsageEvent} from './usage.js';
import {stopTracing} from './observability.js';

if(!process.argv.includes('--live'))throw new Error('Для платного сравнения добавьте --live. Бесплатные проверки входят в npm test.');
const cases=[
  {question:'Кто вчера больше всех писал?',route:'stats',facts:[/Ир[аы]/i,/\b3\b|три/i]},
  {question:'Сколько сообщений сегодня?',route:'stats',facts:[/\b2\b|два/i]},
  {question:'О чём договорились?',route:'summary',facts:[/16:00/,/вокзал/i]},
  {question:'Сравни, как у Иры изменился способ поездки',route:'analysis',facts:[/поезд[аеуом]?\s|поезд[аеуом]?[.,]/i,/автобус/i]},
  {question:'Кто заберёт билеты?',route:'chat',facts:[/Макс/i]}
];
const ledger=process.env.DATABASE_URL?new PostgresStore(process.env.DATABASE_URL):undefined;
const now=Math.floor(Date.parse('2026-03-10T12:00:00Z')/1000);
const messages:TelegramMessage[]=[
  'Раньше я всегда ездила на поезде.','Сегодня у нас сбор?','Билеты где?','Договорились, встречаемся у вокзала в 16:00.',
  'С этого года я всегда езжу на автобусе.','Я заберу билеты.'
].map((text,i)=>({text,message_id:i+1,date:now-(i<4?86400:0)-10+i,chat:{id:-123,type:'group'},
  from:[3,5].includes(i)?{id:2,first_name:'Макс'}:{id:1,first_name:'Ира'}}));

async function run(mode:'baseline'|'routed',item:typeof cases[number]){
  const store=new MemoryStore(),events:UsageEvent[]=[];
  store.recordUsage=async event=>{events.push(event);await ledger?.recordUsage(event);};
  if(ledger)store.modelCallsSince=(model,since)=>ledger.modelCallsSince(model,since);
  const generation=new GroupChat(store);
  const request:TelegramMessage={chat:{id:-123,type:'group'},date:now,message_id:7,from:{id:3,first_name:'Лев'},text:'@FixtureBot '+item.question};
  await store.enqueue(messages.map(m=>telegramDocument(m)!));await store.enqueue([telegramDocument(request)!]);await store.work();
  let answer='',route='chat';
  const start=performance.now();
  if(mode==='baseline'){
    answer=(await generation.generate(item.question,undefined,[],undefined,{chat:'123',botAuthorId:'user999',humor:'light'})).answer;
  }else{
    const bot=new TelegramGroupBot({identity:{id:999,username:'FixtureBot'},groups:new Set(['-123']),humor:'light',store,generation,
      conversations:new MemoryConversations(),state:new MemoryTelegramState(),
      api:{async call<T>(method:string,body?:Record<string,unknown>){if(method==='sendMessage')answer=String(body?.text);return {} as T;}},
      log:line=>{if(line.startsWith('{'))route=JSON.parse(line).route;else if(line.startsWith('Group response'))throw new Error(line);}});
    await bot.process({update_id:7,message:request});
  }
  return {mode,question:item.question,answer,route,expected:item.route,models:events.map(e=>e.model),
    passed:item.facts.every(re=>re.test(answer)),ms:Math.round(performance.now()-start),usage:summarizeUsage(events)};
}

try{
  const path='data/routing-'+Date.now()+'.json';
  await mkdir('data',{recursive:true});
  const rows=[];
  for(const item of cases){
    for(const mode of ['baseline','routed'] as const){
      const row=await run(mode,item);rows.push(row);
      console.log(JSON.stringify({mode,route:row.route,models:row.models,passed:row.passed,ms:row.ms}));
      await writeFile(path,JSON.stringify(rows,null,2));
    }
  }
  for(const mode of ['baseline','routed']){
    const sample=rows.filter(r=>r.mode===mode);
    console.log(JSON.stringify({mode,passed:sample.filter(r=>r.passed).length,calls:sample.reduce((s,r)=>s+r.usage.calls,0),
      estimatedUsd:sample.some(r=>r.usage.unpricedCalls)?null:sample.reduce((s,r)=>s+r.usage.estimatedUsd,0),
      medianMs:sample.map(r=>r.ms).sort((a,b)=>a-b)[Math.floor(sample.length/2)],path}));
  }
  if(rows.some(r=>r.mode==='routed'&&(!r.passed||r.route!==r.expected)))process.exitCode=1;
}finally{await ledger?.close();await stopTracing();}
