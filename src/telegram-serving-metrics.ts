import {AsyncLocalStorage} from 'node:async_hooks';

type RequestKey={botId:string;updateId:number};
export type ServingAttemptMetrics={
  retrievalMs?:number;
  deliveryMs?:number;
  deliveryAttempts:number;
  deliveryRetries:number;
  generationFailed:boolean;
};

const activeRequest=new AsyncLocalStorage<{key:RequestKey;metrics:ServingAttemptMetrics}>();

export function withServingAttempt<T>(key:RequestKey,metrics:ServingAttemptMetrics,run:()=>Promise<T>){
  return activeRequest.run({key,metrics},run);
}

export function servingRequest(){
  return activeRequest.getStore()?.key;
}

export async function measureServingStage<T>(stage:'retrievalMs'|'deliveryMs',run:()=>Promise<T>){
  const metrics=activeRequest.getStore()?.metrics;
  if(!metrics)return run();
  const started=performance.now();
  if(stage==='deliveryMs')metrics.deliveryAttempts++;
  try{return await run();}
  finally{metrics[stage]=(metrics[stage]??0)+Math.round(performance.now()-started);}
}

export function noteServingFailure(kind:'generation'|'deliveryRetry'){
  const metrics=activeRequest.getStore()?.metrics;
  if(!metrics)return;
  if(kind==='generation')metrics.generationFailed=true;
  else metrics.deliveryRetries++;
}
