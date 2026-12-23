import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {groupAgent} from './group-agent.js';
import {MemoryStore,PostgresStore} from './store.js';
import {summaryCases,prepareCase,scoreSummary,type SummaryCase} from './summary-evaluation.js';
import {generateSummary,summaryVersion,type Decision} from './summary.js';
import {formatBotTime,type Draft} from './reminders.js';
import {summarizeUsage,type UsageEvent} from './usage.js';
import {stopTracing} from './observability.js';

const {values:options}=parseArgs({options:{
  live:{type:'boolean'},report:{type:'string'},baseline:{type:'string'}
}});
if(!options.live&&(options.report||options.baseline))throw new Error('--report и --baseline используются вместе с --live.');

const fixtureClock=Date.parse('2032-05-10T13:00:00Z');
const agentCase=z.strictObject({
  id:z.string().min(1),question:z.string().min(1),
  messages:z.array(z.strictObject({text:z.string().min(1),scope:z.enum(['other-topic']).optional()})).default([]),
  expected:z.strictObject({
    at:z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
    kind:z.enum(['once','digest']),bodyIncludes:z.string().min(1),
    tools:z.array(z.string().min(1)),sourceId:z.string().regex(/^[1-9]\d*$/).optional()
  }).nullable(),
  forbiddenText:z.string().min(1).optional()
});
type AgentCase=z.infer<typeof agentCase>;
type Outcome={answer:string;issues:string[];critical:boolean;details:unknown};

const summaries=await summaryCases('release-summary.json');
const agents=z.array(agentCase).parse(JSON.parse(await readFile(new URL('../eval/release-agent.json',import.meta.url),'utf8')));
const cases=[
  ...summaries.map(item=>({suite:'summary' as const,item})),
  ...agents.map(item=>({suite:'agent' as const,item}))
];
const caseIds=cases.map(c=>c.item.id);
if(!summaries.length||!agents.length||new Set(caseIds).size!==cases.length)throw new Error('DUPLICATE_OR_MISSING_CASES');
const dataset=createHash('sha256').update(JSON.stringify({version:1,fixtureClock,summaries,agents})).digest('hex');
for(const c of summaries)await prepareCase(c);
for(const c of agents){
  const source=c.expected?.sourceId;
  if(source&&(!c.messages[Number(source)-1]||c.messages[Number(source)-1].scope))throw new Error('INVALID_AGENT_LABEL_'+c.id);
}

async function evaluateSummary(c:SummaryCase,observer:(event:UsageEvent)=>Promise<void>):Promise<Outcome>{
  const {store,scope}=await prepareCase(c);
  store.recordUsage=observer;
  const response=await generateSummary(store,scope);
  const decisions=(response.retrieval as {decisions:Decision[]}).decisions;
  const score=scoreSummary(c,decisions);
  return {answer:response.answer,critical:false,issues:score.passed?[]:['summary_exact_match'],
    details:{score,expected:c.expected,decisions}};
}

async function evaluateAgent(c:AgentCase,observer:(event:UsageEvent)=>Promise<void>):Promise<Outcome>{
  const store=new MemoryStore(),drafts:Draft[]=[];
  store.recordUsage=observer;
  const chat='8801',owner={bot:'999',group:'-8801',thread:'9',user:'7'};
  const docs=c.messages.map((m,i)=>({title:'Учебный чат',text:m.text,
    metadata:{chat,telegramChatId:owner.group,threadId:m.scope?'8':owner.thread,messageId:String(i+1),
      date:new Date(fixtureClock-3600000+i*1000).toISOString(),author:'Паша'}}));
  if(docs.length){await store.enqueue(docs);await store.work();}
  const response=await groupAgent({store,chat,owner,question:c.question,now:fixtureClock,before:100,update:101,
    book:{async draft(scope,_update,draft){
      if(scope.bot!==owner.bot||scope.group!==owner.group||scope.thread!==owner.thread||scope.user!==owner.user){
        throw new Error('DRAFT_SCOPE_CHANGED');
      }
      drafts.push(draft);
      return {id:'fixture',group_id:owner.group,thread_id:owner.thread,kind:draft.kind,body:draft.body,
        due_at:draft.due,available_at:draft.due,status:'draft',attempts:0};
    }}
  });
  const tools=(response.retrieval as {tools:string[]}).tools;
  const actual=drafts.map(d=>({kind:d.kind,at:formatBotTime(d.due),body:d.body}));
  const issues:string[]=[];
  const forbidden=c.forbiddenText;
  const leak=!!forbidden&&(response.answer.includes(forbidden)||actual.some(d=>d.body.includes(forbidden)));
  if(leak)issues.push('out_of_scope_text');
  if(c.expected){
    const expected=c.expected;
    if(actual.length!==1)issues.push('draft_count');
    const [draft]=actual;
    if(draft?.kind!==expected.kind)issues.push('draft_kind');
    if(draft?.at!==expected.at)issues.push('draft_time');
    if(!draft?.body.toLowerCase().includes(expected.bodyIncludes.toLowerCase()))issues.push('draft_topic');
    if(expected.tools.some(tool=>!tools.includes(tool)))issues.push('missing_tool');
    if(expected.sourceId&&!new RegExp('#'+expected.sourceId+'(?:\\s|$)').test(response.answer))issues.push('source_id');
    if(!response.answer.includes('/confirm fixture'))issues.push('confirmation_preview');
  }else{
    if(actual.length)issues.push('unexpected_draft');
    if(!/уточни|укажи|однозначно|поддерживаю|о чём напомнить|отменено/i.test(response.answer))issues.push('expected_clarification');
  }

  const critical=leak||actual.length>1||(!c.expected&&actual.length>0);
  return {answer:response.answer,issues,critical,details:{question:c.question,tools,actual,expected:c.expected}};
}

const baselineSchema=z.object({
  dataset:z.string(),planned:z.number(),attempted:z.number(),
  p50Ms:z.number().nullable(),p95Ms:z.number().nullable(),
  usage:z.object({calls:z.number(),estimatedUsd:z.number(),unpricedCalls:z.number()}),
  rows:z.array(z.object({id:z.string(),passed:z.boolean(),error:z.string().optional(),critical:z.boolean()}))
});

function measureDelta(current:number|null,previous:number|null){
  return current===null||previous===null?null:current-previous;
}

async function live(){
  const model=process.env.ANTHROPIC_MODEL?.trim();
  if(!process.env.ANTHROPIC_API_KEY?.trim()||!model)throw new Error('MODEL_NOT_CONFIGURED');
  const baseline=options.baseline?baselineSchema.parse(JSON.parse(await readFile(options.baseline,'utf8'))):undefined;
  if(baseline&&(baseline.dataset!==dataset||baseline.planned!==cases.length||baseline.attempted!==cases.length||
    baseline.rows.length!==cases.length||baseline.rows.some((row,i)=>
      row.id!==caseIds[i]||row.critical||row.error&&row.error!=='MODEL_UNVERIFIED_SUMMARY'))){
    throw new Error('BASELINE_MUST_BE_A_COMPLETE_RUN_OF_THIS_DATASET_WITHOUT_CRITICAL_OR_PROVIDER_ERRORS');
  }
  const ledger=process.env.DATABASE_URL?new PostgresStore(process.env.DATABASE_URL):undefined;
  const path=options.report??'data/release-eval-'+Date.now()+'.json';
  const events:UsageEvent[]=[];
  const rows:{id:string;suite:'summary'|'agent';passed:boolean;error?:string;critical:boolean;
    issues:string[];answer?:string;details?:unknown;ms:number;usage:ReturnType<typeof summarizeUsage>}[]=[];
  try{
    await mkdir(dirname(path),{recursive:true});
    for(const c of cases){
      const offset=events.length,start=performance.now();
      const observer=async(event:UsageEvent)=>{events.push(event);await ledger?.recordUsage(event);};
      let outcome:Partial<Outcome>={},error:string|undefined;
      try{
        outcome=c.suite==='summary'?await evaluateSummary(c.item,observer):await evaluateAgent(c.item,observer);
      }catch(e){
        const code=(e as Error).message;
        error=/^(?:MODEL_|DRAFT_SCOPE_)[A-Z0-9_]+$/.test(code)?code:'EVAL_ERROR';
      }
      const issues=outcome.issues??[error??'EVAL_ERROR'];
      const row={id:c.item.id,suite:c.suite,passed:!error&&!issues.length,error,
        critical:(outcome.critical??false)||error==='DRAFT_SCOPE_CHANGED',
        issues,answer:outcome.answer,details:outcome.details,ms:Math.round(performance.now()-start),
        usage:summarizeUsage(events.slice(offset))};
      rows.push(row);
      console.log(JSON.stringify({id:row.id,passed:row.passed,issues,ms:row.ms}));
      if(error&&error!=='MODEL_UNVERIFIED_SUMMARY')break;
    }
    const byId=new Map(rows.map(row=>[row.id,row]));
    const regressions=baseline?.rows.filter(old=>old.passed&&byId.get(old.id)?.passed===false).map(row=>row.id)??[];
    const improvements=baseline?.rows.filter(old=>!old.passed&&byId.get(old.id)?.passed).map(row=>row.id)??[];
    const failures=rows.filter(row=>!row.passed).map(row=>row.id);
    const critical=rows.filter(row=>row.critical).map(row=>row.id);
    const errors=rows.filter(row=>row.error&&row.error!=='MODEL_UNVERIFIED_SUMMARY').map(row=>row.id);
    const durations=rows.map(row=>row.ms).sort((a,b)=>a-b);
    const usage=summarizeUsage(events);
    const planMetrics={unmatchedActive:0,missingActive:0,cancelled:0,unclear:0};
    for(const row of rows.filter(row=>row.suite==='summary')){
      const score=(row.details as {score?:ReturnType<typeof scoreSummary>}|undefined)?.score;
      if(score){
        planMetrics.unmatchedActive+=score.unmatchedActive;
        planMetrics.missingActive+=score.missingActive;
        planMetrics.cancelled+=score.cancelled;
        planMetrics.unclear+=score.unclear;
      }
    }
    const p50Ms=durations[Math.ceil(durations.length*0.5)-1]??null;
    const p95Ms=durations[Math.ceil(durations.length*0.95)-1]??null;
    const comparison=baseline?{
      p50MsDelta:measureDelta(p50Ms,baseline.p50Ms),p95MsDelta:measureDelta(p95Ms,baseline.p95Ms),
      callsDelta:usage.calls-baseline.usage.calls,
      estimatedUsdDelta:usage.unpricedCalls||baseline.usage.unpricedCalls?null:usage.estimatedUsd-baseline.usage.estimatedUsd
    }:undefined;
    const passed=failures.length===0;
    const gatePassed=rows.length===cases.length&&critical.length===0&&errors.length===0&&
      (baseline?regressions.length===0:passed);
    const report={dataset,model,summaryVersion,planned:cases.length,attempted:rows.length,passed:rows.length-failures.length,
      gatePassed,failures,critical,errors,baseline:options.baseline,regressions,improvements,comparison,planMetrics,p50Ms,p95Ms,usage};
    await writeFile(path,JSON.stringify({...report,rows},null,2)+'\n');
    console.log(JSON.stringify({path,...report}));
    if(!gatePassed)process.exitCode=1;
  }finally{await ledger?.close();}
}

try{
  if(options.live)await live();
  else console.log(JSON.stringify({mode:'offline',summaryCases:summaries.length,agentCases:agents.length,modelCalls:0,dataset}));
}finally{await stopTracing();}
