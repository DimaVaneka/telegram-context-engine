import {readFile} from 'node:fs/promises';
import {z} from 'zod';
import {MemoryStore} from './store.js';
import {summaryContext,verifyDecisions,type Decision,type SummaryScope} from './summary.js';

const item=z.object({
  id:z.string(),topic:z.string().optional(),
  messages:z.array(z.union([z.tuple([z.string(),z.string()]),z.tuple([z.string(),z.string(),z.number().int()])])),
  // Source IDs in chronological order, owner, date, required excerpt.
  expected:z.array(z.tuple([z.array(z.number().int().positive()),z.string().nullable(),z.string().nullable(),z.string().min(1)]))
});
export type SummaryCase=z.infer<typeof item>;
export async function summaryCases(file='summary.json'){
  return z.array(item).parse(JSON.parse(await readFile(new URL('../eval/'+file,import.meta.url),'utf8')));
}
export async function prepareCase(c:SummaryCase){
  const store=new MemoryStore();
  const scope:SummaryScope={chat:'123',telegramChatId:'-123',before:c.messages.length+1,botAuthorId:'user0',topic:c.topic??''};
  await store.enqueue(c.messages.map(([author,text,reply],i)=>({
    title:c.id,text,metadata:{author,chat:scope.chat,telegramChatId:scope.telegramChatId,
      messageId:String(i+1),date:'2026-01-01T10:00:00Z',replyTo:reply?String(reply):''}
  })));
  await store.work();
  const messages=summaryContext(await store.recent(scope.chat,180),scope);
  const reference=verifyDecisions({decisions:c.expected.map(([ids,owner,deadline])=>({status:'active',owner,deadline,
    evidence:ids.map(id=>({messageId:String(id),quote:messages.find(m=>m.messageId===String(id))?.text}))}))},messages);
  if(!scoreSummary(c,reference).passed)throw new Error('INVALID_LABEL_'+c.id);
  return {store,scope,messages,reference};
}
export function scoreSummary(c:SummaryCase,actual:Decision[]){
  // Legacy reports contain only active entries and omit status.
  const active=actual.filter(item=>item.status===undefined||item.status==='active');
  const remaining=[...active];
  const unmatched=[...active];
  let matched=0;
  for(const [ids,owner,deadline,excerpt] of c.expected){
    const index=unmatched.findIndex(d=>d.owner===owner&&d.deadline===deadline&&
      ids.every(id=>d.evidence.some(e=>e.messageId===String(id)))&&d.evidence.some(e=>e.quote.includes(excerpt)));
    if(index>=0){matched++;unmatched.splice(index,1);}
  }
  let sources=0,owners=0,deadlines=0,correct=0;
  for(const [ids,owner,deadline,excerpt] of c.expected){
    const index=remaining.findIndex(d=>d.evidence.map(e=>e.messageId).join(',')===ids.join(','));
    if(index<0)continue;
    const [found]=remaining.splice(index,1);
    sources++;
    if(found.owner===owner)owners++;
    if(found.deadline===deadline)deadlines++;
    if(found.owner===owner&&found.deadline===deadline&&found.evidence.some(e=>e.quote.includes(excerpt)))correct++;
  }
  return {passed:correct===c.expected.length&&correct===active.length,expected:c.expected.length,
    predicted:active.length,sources,owners,deadlines,correct,
    unmatchedActive:unmatched.length,missingActive:c.expected.length-matched,
    cancelled:actual.filter(item=>item.status==='cancelled').length,unclear:actual.filter(item=>item.status==='unclear').length};
}
