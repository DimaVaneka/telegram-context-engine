export interface Speech {
  transcribe(audio:Uint8Array,signal?:AbortSignal):Promise<string>;
  synthesize(text:string,signal?:AbortSignal):Promise<Uint8Array>;
}
export const MAX_VOICE_BYTES=8*1024*1024;
export const MAX_VOICE_SECONDS=120;
export async function boundedBytes(response:Response,max:number,tooLarge='VOICE_TOO_LARGE'):Promise<Uint8Array>{
  if(Number(response.headers.get('content-length'))>max){await response.body?.cancel();throw new Error(tooLarge);}
  if(!response.body)throw new Error('EMPTY_AUDIO');
  const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>max)throw new Error(tooLarge);parts.push(value);}}
  catch(error){await reader.cancel().catch(()=>{});throw error;}
  return Buffer.concat(parts);
}
export class HttpSpeech implements Speech {
  constructor(private url:string){}
  async transcribe(audio:Uint8Array,signal?:AbortSignal){
    if(audio.length>MAX_VOICE_BYTES)throw new Error('VOICE_TOO_LARGE');
    let response:Response;
    try{response=await fetch(this.url.replace(/\/$/,'')+'/transcribe',{method:'POST',headers:{'content-type':'audio/ogg'},body:Buffer.from(audio),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(100000)]):AbortSignal.timeout(100000)});}catch{throw new Error('SPEECH_UNAVAILABLE');}
    if(!response.ok)throw new Error(response.status===413?'VOICE_TOO_LONG':response.status===422?'SPEECH_NOT_RECOGNIZED':'SPEECH_UNAVAILABLE');
    const body=await response.json() as any;
    if(typeof body.text!=='string'||!body.text.trim()||body.text.length>4000)throw new Error('SPEECH_NOT_RECOGNIZED');return body.text.trim();
  }
  async synthesize(text:string,signal?:AbortSignal){
    let response:Response;
    try{response=await fetch(this.url.replace(/\/$/,'')+'/synthesize',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:text.slice(0,3600)}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000)});}catch{throw new Error('SPEECH_UNAVAILABLE');}
    if(!response.ok)throw new Error('SPEECH_UNAVAILABLE');const audio=await boundedBytes(response,MAX_VOICE_BYTES);
    if(Buffer.from(audio.subarray(0,4)).toString()!=='OggS')throw new Error('INVALID_SPEECH_AUDIO');return audio;
  }
}
