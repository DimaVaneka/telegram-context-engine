import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {anthropicMessage} from './anthropic.js';
import {GroupChat} from './group-chat.js';
import {MemoryStore,PostgresStore} from './store.js';
import {HttpEmbedder} from './embeddings.js';
import {scoreGroupAnswer} from './group-evaluation.js';
import {loreEvalChat,loreEvalData,loreEvalDocuments,scoreLoreContext} from './lore-evaluation.js';
import {summarizeUsage,type UsageEvent} from './usage.js';
import {stopTracing} from './observability.js';

const {values}=parseArgs({options:{
  live:{type:'boolean'},hybrid:{type:'boolean'},report:{type:'string'},baseline:{type:'string'},limit:{type:'string'}
}});
const raw=await readFile(new URL('../eval/group-lore.json',import.meta.url),'utf8');
const data=loreEvalData(JSON.parse(raw));
const dataset=createHash('sha256').update(raw).digest('hex');
const limit=values.limit?Number(values.limit):data.cases.length;
if(!Number.isInteger(limit)||limit<1||limit>data.cases.length)throw new Error('INVALID_EVAL_LIMIT');
const mode=values.live?'live':'context';
const model=values.live?process.env.ANTHROPIC_MODEL?.trim():null;
if(values.live&&(!model||!process.env.ANTHROPIC_API_KEY?.trim()))throw new Error('MODEL_NOT_CONFIGURED');
const embeddingUrl=process.env.EMBEDDING_URL;
if(values.hybrid&&!embeddingUrl)throw new Error('EMBEDDING_URL_REQUIRED');
const embedder=values.hybrid?new HttpEmbedder(embeddingUrl!):undefined;
const search=embedder?'hybrid':'keyword';
const path=values.report??`data/lore-eval-${mode}-${Date.now()}.json`;

const baselineSchema=z.object({
  dataset:z.string(),mode:z.enum(['live','context']),model:z.string().nullable(),search:z.enum(['keyword','hybrid']),
  rows:z.array(z.object({id:z.string(),context:z.object({passed:z.boolean()}).nullable(),answer:z.object({passed:z.boolean()}).nullable(),
    error:z.string().nullable()})),
  p95Ms:z.number(),estimatedUsd:z.number().nullable()
});
const baseline=values.baseline?baselineSchema.parse(JSON.parse(await readFile(values.baseline,'utf8'))):undefined;
if(baseline&&(baseline.dataset!==dataset||baseline.mode!==mode||baseline.model!==model||baseline.search!==search||
  baseline.rows.length!==data.cases.length||limit!==data.cases.length||
  baseline.rows.some((row,index)=>row.id!==data.cases[index].id||row.error!==null||!row.context||mode==='live'&&!row.answer))){
  throw new Error('BASELINE_MUST_BE_A_COMPLETE_RUN_WITH_MATCHING_CONFIG');
}

const store=new MemoryStore(embedder);
const ledger=values.live&&process.env.DATABASE_URL?new PostgresStore(process.env.DATABASE_URL):undefined;
const events:UsageEvent[]=[];
store.recordUsage=async event=>{events.push(event);await ledger?.recordUsage(event);};
const people=data.people.map(p=>({...p,messages:1}));
type ContextScore=ReturnType<typeof scoreLoreContext>;
type AnswerScore=ReturnType<typeof scoreGroupAnswer>&{text:string};
type Row={id:string;category:string;context:ContextScore|null;answer:AnswerScore|null;error:string|null;
  failure:'execution'|'context'|'answer'|null;contextMs:number|null;ms:number;usage:ReturnType<typeof summarizeUsage>};
const rows:Row[]=[];
try{
  await mkdir(dirname(path),{recursive:true});
  await store.enqueue(loreEvalDocuments(data));
  await store.work();
  if(embedder)await store.indexBatch();
  for(const item of data.cases.slice(0,limit)){
    const started=performance.now(),offset=events.length;
    const captured:{context:ContextScore|null;ms:number|null}={context:null,ms:null};
    let answer:AnswerScore|null=null,error:string|null=null;
    const engine=new GroupChat(store,'banter',undefined,{async context(){return {people,cards:[]};}},
      async (body,observer,signal,selectedModel)=>{
        const messages=z.array(z.object({role:z.string(),content:z.string()})).parse(body.messages);
        const input=messages.find(message=>message.role==='user');
        if(!input)throw new Error('EVAL_MISSING_MODEL_INPUT');
        captured.context=scoreLoreContext(JSON.parse(input.content),item,data);
        captured.ms??=Math.round(performance.now()-started);
        if(embedder&&(await store.retrievalStatus()).error)throw new Error('EVAL_EMBEDDING_FALLBACK');
        if(values.live)return anthropicMessage(body,observer,signal,selectedModel);
        return {stop_reason:'end_turn',content:[{type:'text',text:'{"answer":"Тестовый ответ."}'}]};
      });
    try{
      const result=await engine.generate(item.question,undefined,item.history??[],undefined,{chat:loreEvalChat,replyTo:item.replyTo});
      if(values.live)answer={...scoreGroupAnswer(result.answer,item),text:result.answer};
    }catch(cause){
      const code=cause instanceof Error?cause.message:'';
      error=/^(?:MODEL_|EVAL_)[A-Z0-9_]+$/.test(code)?code:'EVAL_ERROR';
    }
    const observed=captured.context;
    const failure=error?'execution':!observed?.passed?'context':answer&&!answer.passed?'answer':null;
    const row:Row={id:item.id,category:item.category,context:observed,answer,error,failure,contextMs:captured.ms,
      ms:Math.round(performance.now()-started),usage:summarizeUsage(events.slice(offset))};
    rows.push(row);
    console.error(JSON.stringify({id:item.id,context:observed?.passed??null,answer:answer?.passed??null,failure,error}));
    if(error&&/^MODEL_(HTTP_(401|403|402|429)|NOT_CONFIGURED)$/.test(error))break;
  }
  const usage=summarizeUsage(events),estimatedUsd=usage.calls&&!usage.unpricedCalls?usage.estimatedUsd:null;
  const durations=rows.map(row=>row.ms).sort((a,b)=>a-b);
  const p95Ms=durations[Math.ceil(durations.length*0.95)-1];
  const regressions=baseline?.rows.flatMap((previous,index)=>{
    const current=rows[index];
    if(!current)return [{id:previous.id,stage:'missing'}];
    if(previous.context?.passed&&!current.context?.passed)return [{id:previous.id,stage:'context'}];
    return previous.answer?.passed&&!current.answer?.passed?[{id:previous.id,stage:'answer'}]:[];
  });
  const report={dataset,mode,model,search,embeddingModel:embedder?.model??null,planned:limit,
    attempted:rows.length,contextPassed:rows.filter(row=>row.context?.passed).length,
    answerPassed:values.live?rows.filter(row=>row.answer?.passed).length:null,
    passed:rows.filter(row=>!row.failure).length,p95Ms,estimatedUsd,usage,
    comparison:baseline?{regressions,p95DeltaMs:p95Ms-baseline.p95Ms,
      estimatedUsdDelta:estimatedUsd===null||baseline.estimatedUsd===null?null:estimatedUsd-baseline.estimatedUsd}:null,rows};
  await writeFile(path,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({report:path,mode,search,attempted:report.attempted,contextPassed:report.contextPassed,
    answerPassed:report.answerPassed,passed:report.passed,p95Ms,estimatedUsd,modelCalls:usage.calls,comparison:report.comparison}));
  const critical=rows.some(row=>row.error||row.context?.foreign.length||row.id==='group-isolation'&&row.answer?.checks.forbidden===false);
  if(rows.length!==limit||critical||(baseline?!!regressions?.length:report.passed!==limit))process.exitCode=1;
}finally{
  await ledger?.close();
  await store.close();
  await stopTracing();
}
