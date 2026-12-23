import {mkdir,writeFile} from 'node:fs/promises';
import {generateSummary,summaryVersion,type Decision} from './summary.js';
import {prepareCase,scoreSummary,summaryCases} from './summary-evaluation.js';
import {PostgresStore} from './store.js';
import {stopTracing} from './observability.js';
import {summarizeUsage,type UsageEvent} from './usage.js';

const live=process.argv.includes('--live');
const dataset=await summaryCases();
const limit=Number(process.argv.find(a=>a.startsWith('--limit='))?.split('=')[1]??dataset.length);
if(!Number.isInteger(limit)||limit<1||limit>dataset.length)throw new Error('INVALID_EVAL_LIMIT');
if(live&&(!process.env.ANTHROPIC_API_KEY||!process.env.ANTHROPIC_MODEL))throw new Error('MODEL_NOT_CONFIGURED');
const ledger=live&&process.env.DATABASE_URL?new PostgresStore(process.env.DATABASE_URL):undefined;
const rows=[],events:UsageEvent[]=[];
const path='data/summary-eval-'+Date.now()+'.json';
try{
  if(live)await mkdir('data',{recursive:true});
  for(const c of dataset.slice(0,limit)){
    const {store,scope}=await prepareCase(c);
    if(!live)continue;
    const start=performance.now(),offset=events.length;
    store.recordUsage=async event=>{events.push(event);await ledger?.recordUsage(event);};
    let answer:string|undefined,error:string|undefined,decisions:Decision[]=[];
    try{
      const response=await generateSummary(store,scope);
      answer=response.answer;
      decisions=(response.retrieval as {decisions:Decision[]}).decisions;
    }catch(e){
      const code=(e as Error).message;
      error=/^MODEL_[A-Z0-9_]+$/.test(code)?code:'EVAL_ERROR';
    }
    const score=scoreSummary(c,decisions);
    const passed=!error&&score.passed;
    rows.push({id:c.id,...score,passed,answer,error,decisions,ms:Math.round(performance.now()-start),
      usage:summarizeUsage(events.slice(offset))});
    console.log(JSON.stringify({id:c.id,passed,error}));
    if(error&&error!=='MODEL_UNVERIFIED_SUMMARY')break;
  }
  if(!live){
    console.log(JSON.stringify({mode:'offline',labelsValidated:limit,modelCalls:0,note:'Проверена разметка. Для оценки модели нужен --live.'}));
  }else{
    const times=rows.map(r=>r.ms).sort((a,b)=>a-b);
    const passed=rows.filter(r=>r.passed).length;
    const usage=summarizeUsage(events);
    const stats={version:summaryVersion,model:process.env.ANTHROPIC_MODEL,planned:limit,attempted:rows.length,passed,
      errors:rows.filter(r=>r.error).length,expected:rows.reduce((n,r)=>n+r.expected,0),
      predicted:rows.reduce((n,r)=>n+r.predicted,0),correct:rows.reduce((n,r)=>n+r.correct,0),
      p50Ms:times[Math.ceil(times.length*.5)-1],p95Ms:times[Math.ceil(times.length*.95)-1],
      usage,usdPerPassingCase:usage.unpricedCalls||!passed?null:usage.estimatedUsd/passed};
    await writeFile(path,JSON.stringify({...stats,rows},null,2));
    console.log(JSON.stringify({path,...stats}));
    if(passed!==limit)process.exitCode=1;
  }
}finally{await ledger?.close();await stopTracing();}
