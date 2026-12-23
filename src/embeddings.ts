export const EMBEDDING_MODEL='minishlab/potion-multilingual-128M@73908c3438cf03b6a01bcb9611d62b23d0726f08';
export const EMBEDDING_DIMENSIONS=256;
export interface Embedder {readonly model:string;embed(texts:string[]):Promise<number[][]>;}

export class HttpEmbedder implements Embedder {
  readonly model=EMBEDDING_MODEL;
  constructor(private url:string){}
  async embed(texts:string[]){
    if(!texts.length)return [];
    if(texts.length>256){const result:number[][]=[];for(let i=0;i<texts.length;i+=512){
      const batches=await Promise.all([texts.slice(i,i+256),texts.slice(i+256,i+512)].filter(b=>b.length).map(b=>this.embed(b)));result.push(...batches.flat());
    }return result;}
    const response=await fetch(this.url.replace(/\/$/,'')+'/embed',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({texts}),signal:AbortSignal.timeout(20_000)});
    if(!response.ok)throw new Error('EMBEDDING_SERVICE_UNAVAILABLE');
    const body=await response.json() as any;
    if(body.model!==this.model||body.dimensions!==EMBEDDING_DIMENSIONS||!Array.isArray(body.vectors)||body.vectors.length!==texts.length||
      !body.vectors.every((v:unknown)=>Array.isArray(v)&&v.length===EMBEDDING_DIMENSIONS&&v.every(n=>typeof n==='number'&&Number.isFinite(n))))throw new Error('INVALID_EMBEDDING_RESPONSE');
    return body.vectors as number[][];
  }
}
export function usableVector(vector:number[]){return vector.some(n=>n!==0);}
export function vectorLiteral(vector:number[]){
  if(vector.length!==EMBEDDING_DIMENSIONS||!vector.every(Number.isFinite))throw new Error('INVALID_EMBEDDING_VECTOR');
  return '['+vector.join(',')+']';
}
export function reciprocalRankFusion<T extends {id:string}>(lists:T[][],limit:number):T[]{
  const scored=new Map<string,{item:T;score:number}>();
  for(const list of lists){const seen=new Set<string>();list.forEach((item,index)=>{
    if(seen.has(item.id))return;seen.add(item.id);const entry=scored.get(item.id)||{item,score:0};entry.score+=1/(60+index+1);scored.set(item.id,entry);
  });}
  return [...scored.values()].sort((a,b)=>b.score-a.score||a.item.id.localeCompare(b.item.id)).slice(0,limit).map(s=>s.item);
}
