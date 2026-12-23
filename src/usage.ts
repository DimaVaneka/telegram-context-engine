import {randomUUID} from 'node:crypto';

export type UsageEvent={id:string;createdAt:string;provider:string;model:string;inputTokens:number|null;outputTokens:number|null;cacheReadTokens:number;cacheWriteTokens:number;estimatedUsd:number|null;
  telegram?:{botId:string;updateId:number;latencyMs:number;failed:boolean}};
export type UsageSummary={calls:number;inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheWriteTokens:number;estimatedUsd:number;unpricedCalls:number;unmeteredCalls:number;since:string|null};
export type UsageObserver=(event:UsageEvent)=>Promise<void>;
const count=(value:unknown):number|null=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;

// List prices checked 2026-12-21: https://platform.claude.com/docs/en/about-claude/pricing
// Estimates exclude account discounts, credits and taxes. Unknown models stay unpriced.
export function usageEvent(provider:string,model:string,raw:any):UsageEvent{
  const inputTokens=count(raw?.input_tokens),outputTokens=count(raw?.output_tokens);
  const cacheReadTokens=count(raw?.cache_read_input_tokens)??0,cacheWriteTokens=count(raw?.cache_creation_input_tokens)??0;
  let estimatedUsd:number|null=null;
  if(provider==='anthropic'&&/^claude-(haiku|sonnet)-5-5(?:-\d{8})?$/.test(model)&&inputTokens!==null&&outputTokens!==null){
    const shortWrites=count(raw?.cache_creation?.ephemeral_5m_input_tokens)??0;
    const longWrites=count(raw?.cache_creation?.ephemeral_1h_input_tokens)??0;
    if(shortWrites+longWrites===cacheWriteTokens){
      const sonnet=model.startsWith('claude-sonnet-');
      const tier=inputTokens+cacheReadTokens+cacheWriteTokens>100_000?5:1;
      estimatedUsd=sonnet?(inputTokens*2+outputTokens*10+cacheReadTokens*0.10+shortWrites*2.50+longWrites*4)/1_000_000:
        tier*(inputTokens*0.10+outputTokens*0.50+cacheReadTokens*0.01+shortWrites*0.125+longWrites*0.20)/1_000_000;
    }
  }
  return {id:randomUUID(),createdAt:new Date().toISOString(),provider,model,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,estimatedUsd};
}
export function summarizeUsage(events:UsageEvent[]):UsageSummary{
  return events.reduce<UsageSummary>((s,e)=>({calls:s.calls+1,inputTokens:s.inputTokens+(e.inputTokens??0),outputTokens:s.outputTokens+(e.outputTokens??0),
    cacheReadTokens:s.cacheReadTokens+e.cacheReadTokens,cacheWriteTokens:s.cacheWriteTokens+e.cacheWriteTokens,estimatedUsd:s.estimatedUsd+(e.estimatedUsd??0),
    unpricedCalls:s.unpricedCalls+Number(e.estimatedUsd===null),unmeteredCalls:s.unmeteredCalls+Number(e.inputTokens===null||e.outputTokens===null),since:!s.since||e.createdAt<s.since?e.createdAt:s.since}),
    {calls:0,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedUsd:0,unpricedCalls:0,unmeteredCalls:0,since:null});
}
