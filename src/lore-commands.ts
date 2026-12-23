import {chunkDocuments,type Document} from './domain.js';
import type {LoreMemory} from './lore.js';
import type {Store} from './store.js';
import type {BotIdentity,TelegramMessage,TelegramTransport} from './telegram.js';
import {setTimeout as delay} from 'node:timers/promises';
export function loreCommand(message:TelegramMessage,bot:BotIdentity,addressedQuestion?:string){
 const explicit=(message.text||'').trim().match(/^\/(memory|remember|forget)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
 if(explicit){if(explicit[2]&&explicit[2].toLowerCase()!==bot.username.toLowerCase())return;return {action:explicit[1].toLowerCase(),text:explicit[3]?.trim()||''};}
 const question=addressedQuestion?.replace(/^[\s,:]+/,'');
 const natural=question?.match(/^(запомни|запиши|забудь)\s*[:,]?\s+([\s\S]+)$/iu);
 if(natural)return {action:natural[1].toLowerCase()==='забудь'?'forget':'remember',text:natural[2].trim()};
}
export async function handleLoreCommand(options:{memory:LoreMemory;message:TelegramMessage;bot:BotIdentity;api:TelegramTransport;store:Store;doc?:Document;chat:string},command:{action:string;text:string}){
 const {memory,message,api,store,doc,chat}=options;
 if(command.action==='memory'){
  const [status,context]=await Promise.all([memory.status(chat),memory.context(chat,command.text)]);
  const heading=`Память компании: ${status.people} участников из истории, ${status.cards} записей. Разобрано ${status.done} из ${status.total} фрагментов.`+(status.failed?` Не удалось разобрать: ${status.failed}.`:'');
  const cards=context.cards.slice(0,6).map(c=>`\n${c.id.slice(0,8)} · ${c.title}${c.manual?' · закреплено':''}\n${c.summary.slice(0,240)}\n${c.evidence[0]?.author||'Источник'}: «${(c.evidence[0]?.quote||'').slice(0,100)}»`);
  const people=context.people.map(p=>p.name+(p.aliases.length>1?' ('+p.aliases.filter(a=>a!==p.name).slice(0,3).join(', ')+')':'')).join(', ');
  return (heading+'\n\n'+people+cards.join('\n')+'\n\n/remember текст — запомнить\n/remember ID новый текст — исправить запись\n/forget ID — убрать запись').slice(0,3900);
 }
 if(!message.from)return 'Изменять память может администратор группы.';
 const member=await api.call<{status:string}>('getChatMember',{chat_id:message.chat.id,user_id:message.from.id});
 if(!['creator','administrator'].includes(member.status))return 'Поправки в постоянную память сохраняет администратор группы. Попроси его отправить /remember.';
 if(command.action==='forget')return await memory.forget(chat,command.text)?'Убрал эту запись из постоянной памяти. Исходная переписка остаётся в архиве.':'Не нашёл запись с таким ID. Посмотри /memory.';
 let target:string|undefined,text=command.text;const replacement=text.match(/^([a-f0-9-]{8,36})\s+([\s\S]+)$/i);
 if(replacement){target=replacement[1];text=replacement[2];}
 if(!text||text.length>800)return 'Напиши коротко, что запомнить: /remember текст (до 800 символов).';
 if(!doc)return 'Не смог сохранить источник поправки. Отправь команду текстом.';
 const job=await store.enqueue([doc]);for(let i=0;i<100;i++){if((await store.job(job.id))?.status==='done')break;await delay(100);}
 const source=await store.fetch(chunkDocuments([doc])[0].id);if(!source||source.metadata.chat!==chat)return 'Источник поправки ещё сохраняется. Повтори команду чуть позже.';
 try{const card=await memory.remember(chat,text,{...source,seq:'0'},target);return `Запомнил: ${card.summary}\n\nЗапись ${card.id.slice(0,8)}. Исправить: /remember ${card.id.slice(0,8)} новый текст. Убрать: /forget ${card.id.slice(0,8)}.`;}
 catch(e){if((e as Error).message==='LORE_CARD_NOT_FOUND')return 'Не нашёл запись с таким ID. Посмотри /memory.';throw e;}
}
