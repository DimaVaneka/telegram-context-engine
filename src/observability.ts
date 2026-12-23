import {NodeSDK} from '@opentelemetry/sdk-node';
import {LangfuseSpanProcessor} from '@langfuse/otel';
import {startActiveObservation,type LangfuseSpan} from '@langfuse/tracing';
import {usageEvent} from './usage.js';
import {measureServingStage} from './telegram-serving-metrics.js';

const enabled=!!(process.env.LANGFUSE_BASE_URL&&process.env.LANGFUSE_PUBLIC_KEY&&process.env.LANGFUSE_SECRET_KEY);
const processor=enabled?new LangfuseSpanProcessor({flushAt:10,flushInterval:1000}):undefined;
const sdk=processor?new NodeSDK({spanProcessors:[processor]}):undefined;
sdk?.start();

export function traceData(value:unknown,depth=0):unknown{
 if(depth>8)return '[depth limit]';
 if(typeof value==='string')return value.replace(/sk-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{16,}/g,'[redacted]').replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g,'[redacted]').slice(0,12000);
 if(value instanceof Uint8Array)return {bytes:value.length};
 if(Array.isArray(value))return value.slice(0,40).map(v=>traceData(v,depth+1));
 if(value&&typeof value==='object'){
  const media=value as {type?:unknown;data?:unknown;media_type?:unknown};
  if(media.type==='base64'&&typeof media.data==='string'&&typeof media.media_type==='string'){
   return {type:'base64',media_type:media.media_type,encodedBytes:media.data.length};
  }
  return Object.fromEntries(Object.entries(value).slice(0,50).map(([k,v])=>
   [k,/authorization|password|secret|api.?key|token|^file_(?:unique_)?id$/i.test(k)?'[redacted]':traceData(v,depth+1)]));
 }
 return value;
}
export async function traced<T>(name:string,input:unknown,run:()=>Promise<T>):Promise<T>{
 if(!enabled)return run();
 return startActiveObservation(name,async(span:LangfuseSpan)=>{
  span.update({input:traceData(input),version:'telegram-context-engine-0.1.1'});
  try{const result=await run();span.update({output:traceData(result)});return result;}
  catch(error){span.update({level:'ERROR',statusMessage:/^[A-Z0-9_]+$/.test((error as Error).message)?(error as Error).message:'OPERATION_FAILED'});throw error;}
 });
}
export async function tracedModel<T extends {usage?:any;content?:unknown;stop_reason?:unknown}>(model:string,input:unknown,run:()=>Promise<T>):Promise<T>{
 if(!enabled)return run();
 return startActiveObservation('anthropic.generate',async span=>{
  span.update({model,input:traceData(input)});
  try{const result=await run(),u=result.usage,cost=usageEvent('anthropic',model,u).estimatedUsd;span.update({output:traceData(result.content),metadata:{stopReason:result.stop_reason},...(cost!==null?{costDetails:{total:cost}}:{}),...(u?{usageDetails:{input:u.input_tokens||0,output:u.output_tokens||0,input_cached:u.cache_read_input_tokens||0}}:{})});return result;}
  catch(error){span.update({level:'ERROR',statusMessage:'MODEL_CALL_FAILED'});throw error;}
 },{asType:'generation'});
}
export function tracedContext<T>(name:string,input:unknown,run:()=>Promise<T>){
 return traced(name,input,()=>measureServingStage('retrievalMs',run));
}
export async function flushTraces(){await processor?.forceFlush().catch(()=>{});}
export async function stopTracing(){await sdk?.shutdown().catch(()=>{});}
