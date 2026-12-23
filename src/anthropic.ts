import {usageEvent,type UsageObserver} from './usage.js';
import {tracedModel} from './observability.js';
import {servingRequest} from './telegram-serving-metrics.js';

// Keep these bounds in local Zod validation when sending a schema to Claude.
const localSchemaLimits=new Set(['maxItems','minItems','minimum','maximum','exclusiveMinimum','exclusiveMaximum']);
export function anthropicWireSchema(value:unknown):unknown{
  if(Array.isArray(value))return value.map(anthropicWireSchema);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([key])=>!localSchemaLimits.has(key))
    .map(([key,child])=>[key,anthropicWireSchema(child)]));
  return value;
}

export async function anthropicMessage(body:Record<string,unknown>,onUsage?:UsageObserver,signal?:AbortSignal,selectedModel?:string){
  const key=process.env.ANTHROPIC_API_KEY?.trim(),model=selectedModel?.trim()||process.env.ANTHROPIC_MODEL?.trim();
  if(!key||!model)throw new Error('MODEL_NOT_CONFIGURED');
  return tracedModel(model,body,async()=>{
  const request=servingRequest(),started=performance.now();
  const meter=async(raw:unknown,failed:boolean)=>{
    if(!onUsage)return;
    const event=usageEvent('anthropic',model,raw);
    if(request)event.telegram={...request,latencyMs:Math.round(performance.now()-started),failed};
    await onUsage(event);
  };
  let response:Response;
  try{response=await fetch('https://api.anthropic.com/v1/messages',{
    method:'POST',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30_000)]):AbortSignal.timeout(30_000),
    headers:{Authorization:`Bearer ${key}`,'anthropic-version':'2026-10-21','Content-Type':'application/json'},
    body:JSON.stringify({max_tokens:1800,...body,model}),
  });}catch(error){await meter(undefined,true);throw error;}
  // Meter before validating the generated answer: an unusable answer can still cost money.
  const payload=await response.json().catch(()=>null);
  await meter(payload?.usage,!response.ok||!payload);
  if(!response.ok)throw new Error(`MODEL_HTTP_${response.status}`);
  if(!payload)throw new Error('MODEL_INVALID_RESPONSE');
  return payload;
  });
}
