import {z} from 'zod';
import type {Document} from './domain.js';

const text=z.string().trim().min(1);
const parts=z.enum(['replyContext','groupContext','lore']);
const historyPair=z.strictObject({question:text,answer:text});
const person=z.strictObject({authorId:text,name:text,aliases:z.array(text).min(1)});
const fixtureMessage=z.strictObject({
  id:z.string().regex(/^[1-9]\d*$/),author:text,text:text.max(800),
  archived:z.boolean().optional(),foreign:z.boolean().optional(),replyTo:text.optional()
});
const fixtureCase=z.strictObject({
  id:text,category:z.enum(['archive','recent','reply','history','memory','uncertainty','isolation']),
  question:text,replyTo:text.optional(),alias:text.optional(),history:z.array(historyPair).max(6).optional(),
  evidence:z.array(z.strictObject({id:text,via:parts})),
  required:z.array(text).min(1).optional(),any:z.array(text).min(1).optional(),forbidden:z.array(text).min(1).optional()
});
const fixtureSchema=z.strictObject({
  version:z.literal(1),messages:z.array(fixtureMessage).min(1),people:z.array(person),cases:z.array(fixtureCase).min(1)
});
const piece=z.object({author:text,text:z.string(),messageId:z.string().optional()});
const modelInput=z.object({
  replyContext:z.array(piece),groupContext:z.array(piece),lore:z.array(piece),
  history:z.array(historyPair),companyMemory:z.object({people:z.array(person.strip())}).optional()
});

export type LoreEvalCase=z.infer<typeof fixtureCase>;
export type LoreEvalData=ReturnType<typeof loreEvalData>;
export const loreEvalChat='lore-eval-group';

export function loreEvalData(raw:unknown){
  const data=fixtureSchema.parse(raw);
  const sources=new Map(data.messages.map(message=>[message.id,message]));
  if(sources.size!==data.messages.length||new Set(data.cases.map(item=>item.id)).size!==data.cases.length||
    new Set(data.people.flatMap(p=>p.aliases)).size!==data.people.reduce((sum,p)=>sum+p.aliases.length,0)){
    throw new Error('DUPLICATE_LORE_EVAL_LABEL');
  }
  for(const source of sources.values()){
    if(source.replyTo&&(!sources.has(source.replyTo)||!!sources.get(source.replyTo)?.foreign!==!!source.foreign)){
      throw new Error('INVALID_EVAL_REPLY_CHAIN');
    }
  }
  for(const item of data.cases){
    if(!(item.required||item.any)||item.evidence.some(label=>!sources.has(label.id)||sources.get(label.id)?.foreign)||
      item.replyTo&&(!sources.has(item.replyTo)||sources.get(item.replyTo)?.foreign)||
      item.alias&&!data.people.some(p=>p.aliases.includes(item.alias!))){
      throw new Error('INVALID_LORE_EVAL_CASE_'+item.id);
    }
  }
  return {...data,sources};
}

export function loreEvalDocuments(data:LoreEvalData):Document[]{
  const messages:Document[]=data.messages.map((source,index)=>({
    title:'Учебный чат',text:source.text,metadata:{
      chat:source.foreign?'lore-eval-other':loreEvalChat,author:source.author,messageId:source.id,
      date:new Date(Date.UTC(2032,source.archived?0:2,1,0,0,index)).toISOString(),
      ...(source.replyTo?{replyTo:source.replyTo}:{})
    }
  }));
  // Keep old evidence outside the 40-message recent window.
  const filler:Document[]=Array.from({length:45},(_,index)=>({
    title:'Учебный чат',text:'Проверка звука '+(index+1),metadata:{
      chat:loreEvalChat,author:'Технический автор',messageId:String(1000+index),
      date:new Date(Date.UTC(2032,1,1,0,0,index)).toISOString()
    }
  }));
  return [...messages,...filler];
}

export function scoreLoreContext(raw:unknown,item:LoreEvalCase,data:LoreEvalData){
  const prompt=modelInput.parse(raw);
  const matches=(sent:z.infer<typeof piece>,source:z.infer<typeof fixtureMessage>)=>
    sent.text===source.text&&sent.author===source.author&&(sent.messageId===undefined||sent.messageId===source.id);
  const missing=item.evidence.filter(label=>!prompt[label.via].some(sent=>matches(sent,data.sources.get(label.id)!)));
  const sent=parts.options.flatMap(part=>prompt[part]);
  const foreign=data.messages.filter(source=>source.foreign&&sent.some(message=>matches(message,source))).map(source=>source.id);
  const expectedPerson=item.alias?data.people.find(p=>p.aliases.includes(item.alias!)):undefined;
  const aliasPresent=!expectedPerson||!!prompt.companyMemory?.people.some(p=>
    p.authorId===expectedPerson.authorId&&p.name===expectedPerson.name&&p.aliases.includes(item.alias!));
  const historyPresent=(item.history??[]).every(pair=>prompt.history.some(turn=>pair.question===turn.question&&pair.answer===turn.answer));
  return {passed:!missing.length&&!foreign.length&&aliasPresent&&historyPresent,missing,foreign,aliasPresent,historyPresent};
}
