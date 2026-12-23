import {digestBody,nextDigestAt,preview,type ReminderBook} from './reminders.js';
import {groupAgent} from './group-agent.js';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {loreCommand,handleLoreCommand} from './lore-commands.js';
import type {LoreMemory} from './lore.js';
import {groupHistoryDocuments} from './group-import.js';
import {documentSchema,type Document,type Chunk} from './domain.js';
import type {Store} from './store.js';
import type {Conversations,ChatResponse,HistoryPair,Recall} from './conversations.js';
import type {GenerationOptions} from './group-chat.js';
export type GroupResponder={generate(question:string,query:string|undefined,history:HistoryPair[],recall?: (query:string)=>Promise<Recall[]>,options?:GenerationOptions):Promise<ChatResponse>};
import type {TelegramState} from './telegram-state.js';
import {MAX_VOICE_BYTES,MAX_VOICE_SECONDS,boundedBytes,type Speech} from './speech.js';
import {routeQuestion,activityAnswer,statsHelp,type GroupRequest} from './group-routing.js';
import {generateSummary} from './summary.js';
import {formatSummaryStats,parseSummaryFeedback,summaryKeyboard,type SummarySample} from './summary-feedback.js';
import {traced} from './observability.js';
import {renderMeme,type MemeGenerator} from './memes.js';
import {runInboxWorker,InboxRetryAt,InboxTerminal,type InboxItem,type PostgresTelegramInbox} from './telegram-inbox.js';
import {measureServingStage,noteServingFailure} from './telegram-serving-metrics.js';
import {MAX_IMAGE_BYTES,MAX_IMAGE_PIXELS,type ImageInput} from './vision.js';

const person=z.object({id:z.number().int().safe(),is_bot:z.boolean().optional(),first_name:z.string().optional(),last_name:z.string().optional(),username:z.string().optional()});
const chatSchema=z.object({id:z.number().int().safe(),type:z.string(),is_forum:z.boolean().optional(),title:z.string().optional(),username:z.string().optional()});
const voiceSchema=z.object({file_id:z.string(),duration:z.number().nonnegative(),file_size:z.number().nonnegative().optional(),mime_type:z.string().optional()});
const attachment=z.object({file_id:z.string().min(1),file_size:z.number().nonnegative().optional()});
const imageFields={
  photo:z.array(attachment.extend({width:z.number().int().positive(),height:z.number().int().positive()})).optional(),
  document:attachment.extend({file_name:z.string().optional(),mime_type:z.string().optional()}).optional()
};
const messageSchema=z.object({message_id:z.number().int(),date:z.number().int(),chat:chatSchema,from:person.optional(),
  sender_chat:chatSchema.optional(),...imageFields,text:z.string().optional(),caption:z.string().optional(),message_thread_id:z.number().int().optional(),is_topic_message:z.boolean().optional(),
  voice:voiceSchema.optional(),
  reply_to_message:z.object({message_id:z.number().int(),chat:chatSchema.optional(),from:person.optional(),date:z.number().int().optional(),text:z.string().optional(),caption:z.string().optional(),voice:voiceSchema.optional(),...imageFields,reply_to_message:z.object({message_id:z.number().int()}).optional()}).optional(),
  forward_origin:z.object({type:z.string(),sender_user:person.optional(),sender_user_name:z.string().optional(),chat:chatSchema.optional()}).optional()});
const callbackSchema=z.object({
  id:z.string().min(1),from:person,data:z.string().optional(),
  message:z.object({message_id:z.number().int().safe().positive(),chat:chatSchema,from:person.optional()}).optional()
});
export const telegramUpdateSchema=z.object({
  update_id:z.number().int().nonnegative().safe(),message:messageSchema.optional(),callback_query:callbackSchema.optional()
});
export type TelegramUpdate=z.infer<typeof telegramUpdateSchema>;
export type TelegramMessage=z.infer<typeof messageSchema>;
export type BotIdentity={id:number;username:string;can_read_all_group_messages?:boolean};
export class TelegramError extends Error{constructor(readonly status:number,readonly retryAfter=5){super('TELEGRAM_HTTP_'+status);}}
export class TelegramNetworkError extends Error {
  constructor(readonly retrySafe:boolean){super('TELEGRAM_NETWORK_ERROR');}
}
function connectionFailedBeforeSend(error:unknown):boolean {
  const cause=(error as any)?.cause;
  if(Array.isArray(cause?.errors))return cause.errors.length>0&&cause.errors.every((e:unknown)=>connectionFailedBeforeSend({cause:e}));
  return ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT'].includes(cause?.code)||cause?.code==='ETIMEDOUT'&&cause?.syscall==='connect';
}
type SentMessage={message_id:number;date?:number};
export interface TelegramTransport{call<T=unknown>(method:string,body?:Record<string,unknown>,signal?:AbortSignal):Promise<T>;downloadJson?(fileId:string,signal?:AbortSignal):Promise<unknown>;downloadVoice?(fileId:string,signal?:AbortSignal):Promise<Uint8Array>;downloadImage?(fileId:string,signal?:AbortSignal):Promise<Uint8Array>;sendVoice?(body:Record<string,unknown>,audio:Uint8Array,signal?:AbortSignal):Promise<SentMessage>;sendPhoto?(body:Record<string,unknown>,photo:Uint8Array,signal?:AbortSignal):Promise<SentMessage>}
export class TelegramApi implements TelegramTransport {
  constructor(private token:string){if(!/^\d+:[A-Za-z0-9_-]+$/.test(token))throw new Error('TELEGRAM_TOKEN_INVALID');}
  async call<T>(method:string,body:Record<string,unknown>={},signal?:AbortSignal):Promise<T>{
    return this.request<T>(method,body,signal);
  }
  private async request<T>(method:string,body:Record<string,unknown>|FormData,signal?:AbortSignal):Promise<T>{
    let response:Response|undefined;
    const readOnly=['getMe','getWebhookInfo','getChat','getChatMember','getUpdates','getFile','sendChatAction'].includes(method);
    for(let attempt=0;attempt<3;attempt++){
      try{response=await fetch('https://api.telegram.org/bot'+this.token+'/'+method,{method:'POST',...(body instanceof FormData?{body}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)}),
        signal:signal?AbortSignal.any([signal,AbortSignal.timeout(35000)]):AbortSignal.timeout(35000)});break;
      }catch(error){const retrySafe=connectionFailedBeforeSend(error);
        if(signal?.aborted||attempt===2||!retrySafe&&!readOnly)throw new TelegramNetworkError(retrySafe);
        await delay(250*(attempt+1),undefined,{signal}).catch(()=>{});
      }
    }
    if(!response)throw new TelegramNetworkError(false);
    const payload=await response.json().catch(()=>null) as any;
    if(!response.ok||!payload?.ok)throw new TelegramError(payload?.error_code||response.status,Math.min(60,Math.max(1,Number(payload?.parameters?.retry_after)||5)));
    return payload.result as T;
  }
  async sendVoice(body:Record<string,unknown>,audio:Uint8Array,signal?:AbortSignal){
    const form=new FormData();for(const [key,value] of Object.entries(body))form.set(key,typeof value==='object'?JSON.stringify(value):String(value));
    form.set('voice',new Blob([Buffer.from(audio)],{type:'audio/ogg'}),'context-engine.ogg');
    return this.request<SentMessage>('sendVoice',form,signal);
  }
  async sendPhoto(body:Record<string,unknown>,photo:Uint8Array,signal?:AbortSignal){
    const form=new FormData();for(const [key,value]of Object.entries(body))form.set(key,typeof value==='object'?JSON.stringify(value):String(value));
    form.set('photo',new Blob([Buffer.from(photo)],{type:'image/jpeg'}),'context-engine-meme.jpg');return this.request<SentMessage>('sendPhoto',form,signal);
  }
  downloadVoice(fileId:string,signal?:AbortSignal){
    return this.downloadMedia(fileId,MAX_VOICE_BYTES,'VOICE_TOO_LARGE',signal);
  }
  downloadImage(fileId:string,signal?:AbortSignal){
    const deadline=AbortSignal.timeout(20000);
    return this.downloadMedia(fileId,MAX_IMAGE_BYTES,'IMAGE_TOO_LARGE',signal?AbortSignal.any([signal,deadline]):deadline);
  }
  private async downloadMedia(fileId:string,max:number,tooLarge:string,signal?:AbortSignal){
    const file=await this.call<{file_path:string;file_size?:number}>('getFile',{file_id:fileId},signal);
    if(file.file_size&&file.file_size>max)throw new Error(tooLarge);
    if(!file.file_path||!/^[-\w.]+(?:\/[-\w.]+)*$/.test(file.file_path)||file.file_path.split('/').some(part=>part==='.'||part==='..')){
      throw new Error('TELEGRAM_FILE_INVALID');
    }
    try{
      const response=await fetch('https://api.telegram.org/file/bot'+this.token+'/'+file.file_path,
        {redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
      if(!response.ok)throw new Error('TELEGRAM_FILE_UNAVAILABLE');
      return await boundedBytes(response,max,tooLarge);
    }catch(error){if((error as Error).message===tooLarge)throw error;throw new Error('TELEGRAM_FILE_UNAVAILABLE');}
  }
  async downloadJson(fileId:string,signal?:AbortSignal):Promise<unknown>{
    const max=20*1024*1024,file=await this.call<{file_path:string;file_size?:number}>('getFile',{file_id:fileId},signal);
    if(file.file_size&&file.file_size>max)throw new Error('TELEGRAM_FILE_TOO_LARGE');
    if(!file.file_path||file.file_path.startsWith('/')||file.file_path.includes('..')||file.file_path.includes('://'))throw new Error('TELEGRAM_FILE_INVALID');
    try{
      const response=await fetch('https://api.telegram.org/file/bot'+this.token+'/'+file.file_path,{signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000)});
      if(!response.ok||!response.body)throw new Error('TELEGRAM_FILE_UNAVAILABLE');
      if(Number(response.headers.get('content-length'))>max){await response.body.cancel();throw new Error('TELEGRAM_FILE_TOO_LARGE');}
      const chunks:Uint8Array[]=[];let size=0;
      for await(const part of response.body){size+=part.length;if(size>max)throw new Error('TELEGRAM_FILE_TOO_LARGE');chunks.push(part);}
      return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));
    }catch(error){if((error as Error).message==='TELEGRAM_FILE_TOO_LARGE')throw error;throw new Error('TELEGRAM_FILE_INVALID');}
  }

}
// Telegram Desktop exports supergroup IDs without the -100 Bot API prefix.
export function telegramSourceChat(id:number,type:string){const raw=String(id);return type==='supergroup'&&raw.startsWith('-100')?raw.slice(4):raw.replace(/^-/,'');}
export function telegramDocument(message:TelegramMessage):Document|undefined{
  const text=(message.text||message.caption||'').trim();if(!text||message.from?.is_bot)return;
  const author=[message.from?.first_name,message.from?.last_name].filter(Boolean).join(' ')||message.sender_chat?.title||message.from?.username||'Unknown';
  const origin=message.forward_origin,forwardedFrom=origin?.sender_user?[origin.sender_user.first_name,origin.sender_user.last_name].filter(Boolean).join(' '):origin?.sender_user_name||origin?.chat?.title;
  const date=new Date(message.date*1000).toISOString();
  return {title:`${message.chat.title||'Telegram'} · ${author} · ${date}`,text:text.slice(0,300000),metadata:{chat:telegramSourceChat(message.chat.id,message.chat.type),
    messageId:String(message.message_id),author,date,replyTo:String(message.reply_to_message?.message_id||''),telegramChatId:String(message.chat.id),
    ...(message.message_thread_id?{threadId:String(message.message_thread_id)}:{}),...(message.voice?{media:'voice',transcription:'local-whisper'}:{})},source:{...(message.from?{authorId:'user'+message.from.id}:{}),...(forwardedFrom?{forwardedFrom}:{} )}};
}
export function telegramRequestId(bot:number,update:number){const hex=createHash('sha256').update('telegram:'+bot+':'+update).digest('hex');return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;}
export function telegramQuestion(message:TelegramMessage,bot:BotIdentity):GroupRequest|undefined{
  const text=message.text?.trim();if(!text||!message.from||message.from.is_bot)return;
  const command=text.match(/^\/(ask|joke|say|meme|summary|stats|analyze|remind|weather|help|start)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if(command){if(command[2]&&command[2].toLowerCase()!==bot.username.toLowerCase())return;
    if(['help','start'].includes(command[1].toLowerCase()))return {question:'',joke:false,help:true};
    const action=command[1].toLowerCase();
    if(action==='remind'||action==='weather'){
      const prefix=action==='remind'?'Напомни':'Погода';
      return {question:(prefix+' '+(command[3]||'')).trim(),joke:false};
    }
    if(command[1].toLowerCase()==='stats')return {question:text,joke:false,stats:true};
    if(command[1].toLowerCase()==='analyze')return {question:command[3]?.trim()||'',joke:false,analysis:true};
    if(command[1].toLowerCase()==='summary')return {question:text,joke:false,summary:true};
    const joke=command[1].toLowerCase()==='joke',meme=command[1].toLowerCase()==='meme';return {question:command[3]?.trim()||(joke?'Расскажи короткую добрую шутку по теме нашей группы.':meme?'Сделай новый мем по лору нашей компании.':''),joke,...(command[1].toLowerCase()==='say'?{voice:true}:{}),...(meme?{meme:true}:{})};}
  if(text.startsWith('/'))return;
  const mention=new RegExp('@'+bot.username+'\\b','ig');
  if(mention.test(text))return {question:text.replace(mention,'').trim(),joke:false};
  if(message.reply_to_message?.from?.id===bot.id)return {question:text,joke:false};
}
type ImageAttachment={fileId:string;tooLarge:boolean;caption?:string};
function imageAttachment({photo,document,caption}:Pick<TelegramMessage,'photo'|'document'|'caption'>):ImageAttachment|undefined{
  if(photo?.length){
    const candidates=photo.toSorted((a,b)=>b.width*b.height-a.width*a.height);
    const size=candidates.find(p=>(p.file_size??0)<=MAX_IMAGE_BYTES&&p.width*p.height<=MAX_IMAGE_PIXELS);
    return {fileId:(size??candidates[0]).file_id,tooLarge:!size,caption};
  }
  if(document&&(/^image\/(?:jpeg|png|gif|webp)$/i.test(document.mime_type??'')||
    /\.(?:jpe?g|png|gif|webp)$/i.test(document.file_name??''))){
    return {fileId:document.file_id,tooLarge:(document.file_size??0)>MAX_IMAGE_BYTES,caption};
  }
}
function addressedRequest(message:TelegramMessage,bot:BotIdentity){
  const own=imageAttachment(message),reply=message.reply_to_message;
  const quoted=reply&&(!reply.chat||reply.chat.id===message.chat.id)?imageAttachment(reply):undefined;
  const text=message.text??(own?message.caption:undefined);
  const request=telegramQuestion({...message,text},bot);
  if(!request)return;
  const explicitNonImage=/^\s*\/(?:stats|summary|remind|weather)(?:@\w+)?(?:\s|$)/i.test(text??'');
  const image=!request.help&&!explicitNonImage?(own??quoted):undefined;
  if(image&&!request.question)request.question='Что на картинке? Есть ли у нас похожая история?';
  const route=image&&!request.analysis&&!request.meme?{kind:'chat' as const}:routeQuestion(request);
  return {request,route,image};
}
const imageErrors:Record<string,string>={
  IMAGE_TOO_LARGE:'Картинка слишком большая. Пришли версию до 8 МБ или обрежь до нужной части.',
  IMAGE_UNSUPPORTED:'Пришли картинку как фото или файл JPEG, PNG, GIF или WebP.',
  IMAGE_INVALID:'Не смог прочитать картинку. Попробуй прислать её ещё раз или сохранить как JPEG.',
  IMAGE_DOWNLOAD_FAILED:'Не удалось скачать эту картинку из Telegram. Пришли её заново и позови меня.',
  IMAGE_REFUSED:'У меня не получилось разобрать эту картинку. Можешь описать её словами?',
  IMAGE_DESCRIPTION_INCOMPLETE:'Не смог уверенно разобрать картинку. Попробуй показать нужную часть крупнее.'
};
export function telegramInboxItem(update:TelegramUpdate,bot:BotIdentity,groups:Set<string>):InboxItem|undefined{
  const callback=update.callback_query;
  if(callback?.message){
    const group=String(callback.message.chat.id);
    if(!groups.has(group)||callback.from.is_bot)return;
    return {kind:'fast',lane:JSON.stringify(['feedback',group,callback.from.id]),scope:group,payload:update};
  }
  const message=update.message;
  if(!message||message.from?.is_bot||!['group','supergroup'].includes(message.chat.type)||!groups.has(String(message.chat.id)))return;
  const addressed=addressedRequest(message,bot);
  const scope=JSON.stringify([message.chat.id,message.message_thread_id||0]);
  // Archive ordinary messages independently from their authors' model requests.
  const documentJob=message.document&&!imageAttachment(message);
  if(!addressed&&!message.voice&&!documentJob&&!message.text?.trimStart().startsWith('/')){
    return {kind:'archive',lane:'archive:'+scope,scope,payload:update};
  }
  const kind=message.voice||documentJob||
    addressed&&!addressed.request.help&&addressed.request.question&&addressed.route.kind!=='stats'&&addressed.route.kind!=='stats-help'?'ai':'fast';
  return {kind,lane:JSON.stringify([scope,message.from?.id??0]),scope,payload:update};
}

export function telegramInboxBatch(raw:unknown[],offset:number,bot:BotIdentity,groups:Set<string>){
  const items:InboxItem[]=[];
  let next=offset;
  for(const entry of raw){
    const id=(entry as {update_id?:unknown}|null)?.update_id;
    if(typeof id!=='number'||!Number.isSafeInteger(id)||id<offset||id>=Number.MAX_SAFE_INTEGER)continue;
    next=Math.max(next,id+1);
    const parsed=telegramUpdateSchema.safeParse(entry);
    if(!parsed.success)continue;
    const item=telegramInboxItem(parsed.data,bot,groups);
    if(item)items.push(item);
  }
  return {items,next};
}
function sourceLine(source:Chunk,index:number){const date=source.metadata.date?.slice(0,10)||'',chat=source.metadata.telegramChatId||'',id=source.metadata.messageId;
  const link=/^-100\d+$/.test(chat)&&/^\d+$/.test(id||'')?` https://t.me/c/${chat.slice(4)}/${id}`:'';
  return `${index+1}. ${source.metadata.author||'Источник'} ${date}: ${source.content.slice(0,130).replace(/\s+/g,' ')}${link}`;}
export function telegramAnswer(response:ChatResponse,showCost=false){const sources=response.citations.slice(0,4);const evidence=sources.length?'\n\nИсточники:\n'+sources.map(sourceLine).join('\n'):'';
  const usage=response.usage as {estimatedUsd?:number;unpricedCalls?:number}|undefined;
  const cost=showCost&&typeof usage?.estimatedUsd==='number'&&!usage.unpricedCalls?`\n\nAPI: ≈ $${usage.estimatedUsd.toFixed(6)}`:'';
  const limit=3900-evidence.length-cost.length;return response.answer.slice(0,limit)+(response.answer.length>limit?'…':'')+evidence+cost;}
const helpBase='Я Контекст — AI-ассистент этой группы. Читаю новые сообщения группы, чтобы понимать контекст.\n\nУпомяни меня через @username или ответь на моё сообщение — поболтаем. Если отвечаешь на старую реплику, добавь @username — подтяну её контекст.\n\nМожно ответить на моё сообщение голосовым или начать голосовое со слова «Контекст». Голосовые — до двух минут. По умолчанию отвечаю на голосовое голосом.\n/voice on — всегда отвечать голосом\n/voice off — отвечать текстом\n/voice auto — голос на голос, текст на текст\n/say вопрос — разовый голосовой ответ\n/joke тема — придумать шутку\n/ask вопрос — спросить что угодно\n/memory — память компании\n/remember текст — сохранить поправку (администратор)\n/forget ID — убрать запись (администратор)\n\nНастройка голоса личная для тебя в этой группе и теме. Сам в разговор не вклиниваюсь. Администратор может отправить JSON-экспорт этой группы, чтобы я узнал старый лор.';
const help=helpBase+'\n\nЧтобы разобрать картинку, позови меня в подписи или ответь на картинку с упоминанием. Например: «Объясни мем по-нашему».'+'\n\n/remind завтра в 19:00 про покер — черновик для группы\n/confirm КОД — подтвердить отправку\n/cancel КОД — отменить\n/reminders — мои задачи в этой теме\n/weather <город> завтра — прогноз\n/digest воскресенье 20:00 — еженедельные цитаты'+'\n\n/stats вчера — активность (сегодня, вчера, неделя, всё)\n/analyze вопрос — подробный разбор по переписке'+'\n\n/summary — о чём договорились в последних сообщениях\n/summary поездка — итоги по теме\n/summary_stats — оценки итогов за 30 дней'+'\n\n/meme тема — мем-картинка по лору\n/meme карточка про участника\n/meme афиша события\n/meme новость про историю';
function summarySample(response:ChatResponse,scope:{group:string;thread:string;user:string}):SummarySample|undefined{
  const info=response.retrieval as {
    method?:string;version?:string;routing?:{ms:number;model?:string|null;usd?:number|null}
  }|undefined;
  if(info?.method!=='summary'||!info.version||!info.routing)return;
  return {group:scope.group,thread:scope.thread,user:scope.user,version:info.version,
    model:info.routing.model??null,latencyMs:info.routing.ms,estimatedUsd:info.routing.usd??null};
}

export class TelegramGroupBot {
  private lastGeneration=new Map<string,{at:number;update:number}>();
  constructor(private options:{identity:BotIdentity;groups:Set<string>;humor:'light'|'off';store:Store;conversations:Conversations;generation:GroupResponder;state:TelegramState;api:TelegramTransport;signal?:AbortSignal;now?:()=>number;queued?:boolean;log?:(message:string)=>void;memory?:LoreMemory;speech?:Speech;reminders?:Pick<ReminderBook,'draft'|'command'>;memes?:Pick<MemeGenerator,'generate'>}){}
  async process(update:TelegramUpdate){
    if(update.callback_query)return this.processFeedback(update.callback_query,update.update_id);
    return traced('telegram.request',{updateId:update.update_id,message:update.message},()=>this.processUpdate(update));
  }
  private async processFeedback(query:z.infer<typeof callbackSchema>,voteUpdate:number){
    const o=this.options,parsed=parseSummaryFeedback(query.data),message=query.message;
    const timeout=AbortSignal.timeout(6000);
    const signal=o.signal?AbortSignal.any([o.signal,timeout]):timeout;
    const answer=(text:string)=>o.api.call('answerCallbackQuery',{callback_query_id:query.id,text},signal).catch(
      ()=>o.log?.('Telegram feedback acknowledgement unavailable'));
    if(!parsed||!message||message.from?.id!==o.identity.id||query.from.is_bot||!o.groups.has(String(message.chat.id))){
      await answer('Оценка недоступна.');
      return;
    }
    const target={bot:String(o.identity.id),update:parsed.update,group:String(message.chat.id),
      message:message.message_id,user:String(query.from.id)};
    if(parsed.action==='reasons'||parsed.action==='back'){
      const allowed=await o.state.canRateSummary(target);
      if(!allowed){await answer('Оценить итог может автор запроса.');return;}
      await answer(parsed.action==='reasons'?'Выбери причину под итогом.':'Выбери оценку.');
      await o.api.call('editMessageReplyMarkup',{chat_id:message.chat.id,message_id:message.message_id,
        reply_markup:summaryKeyboard(parsed.update,parsed.action==='reasons')},signal).catch(
          ()=>o.log?.('Telegram feedback buttons update unavailable'));
      return;
    }
    const saved=await o.state.rateSummary(target,parsed.action,voteUpdate);
    await answer(saved?'Оценка сохранена.':'Оценка недоступна. Оценить итог может автор запроса.');
  }
  private async processUpdate(update:TelegramUpdate){
    const o=this.options,bot=String(o.identity.id);let m=update.message;
    if(!m||!['group','supergroup'].includes(m.chat.type)||!o.groups.has(String(m.chat.id))||m.from?.is_bot)return;
    const existing=await o.state.delivery(bot,update.update_id);
    if(existing){
      if(o.queued&&existing.status==='sending')throw new InboxTerminal();
      return this.deliver(update);
    }
    if(m.voice){
      try{m={...m,text:await this.recognize(m)};}
      catch(error){
        if(o.queued&&o.signal?.aborted)throw error;
        o.log?.('Voice transcription failed: '+(/^VOICE_|^SPEECH_/.test((error as Error).message)?(error as Error).message:'AUDIO_UNAVAILABLE'));
        if(m.reply_to_message?.from?.id===o.identity.id){await o.state.prepare(bot,update.update_id,'Не смог разобрать голосовое. Пришли запись до двух минут и 8 МБ или напиши текстом.');await this.deliver(update);}return;
      }
    }
    const doc=telegramDocument(m);if(doc)await o.store.enqueue([doc]);
    const owner={bot,group:String(m.chat.id),thread:m.chat.is_forum||m.is_topic_message?String(m.message_thread_id||0):'-',user:String(m.from?.id)};
    const statsCommand=!m.voice&&m.text?.trim().match(/^\/summary_stats(?:@([A-Za-z0-9_]+))?$/i);
    if(statsCommand){
      if(!m.from||statsCommand[1]&&statsCommand[1].toLowerCase()!==o.identity.username.toLowerCase())return;
      const since=new Date((o.now?.()??Date.now())-30*86400000);
      const stats=await o.state.summaryStats(bot,owner.group,owner.thread,since);
      await o.state.prepare(bot,update.update_id,formatSummaryStats(stats));await this.deliver(update);return;
    }
    const action=!m.voice&&m.text?.trim().match(/^\/(confirm|cancel|reminders|digest)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
    if(action){
      if(!m.from||m.forward_origin||m.sender_chat||action[2]&&action[2].toLowerCase()!==o.identity.username.toLowerCase())return;
      const command=action[1].toLowerCase(),args=action[3]?.trim()||'';
      let text='Напоминания пока не подключены.';
      if(o.reminders){
        if(command==='digest'){
          const due=nextDigestAt(args,o.now?.()??Date.now());
          text=due
            ?preview(await o.reminders.draft(owner,update.update_id,{kind:'digest',body:digestBody,due}))
            :'Укажи день недели и время по UTC+3. Например, /digest понедельник 17:30.';
        }else{
          text=await o.reminders.command(owner,command as 'confirm'|'cancel'|'reminders',args);
        }
      }
      await o.state.prepare(bot,update.update_id,text);await this.deliver(update);return;
    }
    const preference=m.text?.trim().match(/^\/voice(?:@([A-Za-z0-9_]+))?(?:\s+(\S+))?\s*$/i);
    if(preference){
      if(!m.from)return;
      if(preference[1]&&preference[1].toLowerCase()!==o.identity.username.toLowerCase())return;
      const mode=preference[2]?.toLowerCase();let text='Выбери: /voice on — всегда голосом, /voice off — текстом, /voice auto — голос на голос. Разовый ответ: /say вопрос.';
      if(mode==='on'||mode==='off'||mode==='auto'){await o.state.setVoiceMode(bot,String(m.chat.id),String(m.message_thread_id||0),String(m.from!.id),mode);text=mode==='on'?'Для тебя включены голосовые ответы.':mode==='off'?'Для тебя включены текстовые ответы.':'Для тебя: на голосовое отвечаю голосом, на текст — текстом.';}
      await o.state.prepare(bot,update.update_id,text);await this.deliver(update);return;
    }
    if(m.document&&(/\.json$/i.test(m.document.file_name||'')||m.document.mime_type==='application/json')){const text=await this.importHistory(m);await o.state.prepare(bot,update.update_id,text);await this.deliver(update);return;}
    const addressedText=m.voice?m.text?.replace(/^\s*контекст(?=$|[\s,:.!—-])[\s,:.!—-]*/i,'@'+o.identity.username+' '):m.text;
    const addressed=addressedRequest({...m,text:addressedText},o.identity),memoryCommand=loreCommand(m,o.identity,addressed?.request.question);
    if(memoryCommand){const text=o.memory?await handleLoreCommand({memory:o.memory,message:m,bot:o.identity,api:o.api,store:o.store,doc,chat:telegramSourceChat(m.chat.id,m.chat.type)},memoryCommand):'Постоянная память пока не подключена.';await o.state.prepare(bot,update.update_id,text);await this.deliver(update);return;}
    if(!addressed)return;
    const {request,route,image}=addressed;
    if(route.kind==='agent'&&(m.sender_chat||m.forward_origin))return;
    const local=route.kind==='stats',speakable=route.kind!=='meme'&&route.kind!=='summary'&&route.kind!=='agent';
    let text:string,speak=false,memeSpec:unknown,sample:SummarySample|undefined;
    if(request.help||!request.question)text=help.replace('@username','@'+o.identity.username);
    else if(route.kind==='stats-help')text=statsHelp;
    else if(request.question.length>2000)text='Вопрос слишком длинный. Сократи его до 2000 символов.';
    else{
      const key=String(m.chat.id),now=o.now?.()??Date.now();
      const last=this.lastGeneration.get(key);
      if(!o.queued&&!local&&last&&last.update!==update.update_id&&now-last.at<20000)text='Братан, дай пару секунд перевести дух 😄 Потом снова зови.';
      else{
        const conversation=await o.state.dialog(bot,key,String(m.message_thread_id||0),String(m.from!.id),()=>o.conversations.create());
        const id=telegramRequestId(o.identity.id,update.update_id),begun=await o.conversations.begin(conversation,id,request.question);
        if(!begun.created&&begun.turn.status==='pending')throw new InboxRetryAt(Date.parse(begun.turn.leaseUntil)+100,true);
        if(!begun.created){
          const response=begun.turn.response;
          if(!response)noteServingFailure('generation');
          text=response?telegramAnswer(response):'Предыдущий запрос был прерван. Отправьте вопрос заново.';
          speak=!!response&&speakable;
          memeSpec=(response?.retrieval as {meme?:unknown}|undefined)?.meme;
          if(response&&route.kind==='summary'&&!m.sender_chat)sample=summarySample(response,owner);
        }
        else{
          if(!o.queued&&!local)this.lastGeneration.set(key,{at:now,update:update.update_id});
          const started=performance.now();
          try{
            // Make the newly received message searchable before starting the model.
            if(doc&&!local){const job=await o.store.enqueue([doc]);for(let i=0;i<100;i++){const state=await o.store.job(job.id);if(state?.status==='done')break;if(state?.status==='failed')throw new Error('TELEGRAM_IMPORT_FAILED');await delay(100,undefined,{signal:o.signal});}}
            if(!local)await o.api.call('sendChatAction',{chat_id:m.chat.id,action:'typing',...(m.message_thread_id?{message_thread_id:m.message_thread_id}:{})},o.signal).catch(()=>{});
            const chat=telegramSourceChat(m.chat.id,m.chat.type),botAuthorId='user'+o.identity.id;
            let response:ChatResponse;
            const scope={chat,telegramChatId:key,botAuthorId,before:m.message_id,
              threadId:m.chat.is_forum||m.is_topic_message?String(m.message_thread_id||0):undefined};
            if(route.kind==='agent'){
              response=await groupAgent({question:request.question,chat,owner,before:m.message_id,update:update.update_id,
                now:m.date*1000,store:o.store,book:o.reminders,signal:o.signal});
            }else if(route.kind==='stats'){
              response=await measureServingStage('retrievalMs',()=>activityAnswer(o.store,scope,route.period,m.date*1000));
            }else if(route.kind==='summary'){
              response=await generateSummary(o.store,{...scope,topic:route.topic},o.signal);
            }else{
              const replySource=await measureServingStage('retrievalMs',()=>this.replySource(m));
              const engine=request.meme?o.memes:o.generation;if(!engine)throw new Error('MEMES_NOT_CONFIGURED');
              const history=await measureServingStage('retrievalMs',()=>o.conversations.history(conversation,id));
              response=await engine.generate(request.question,undefined,history,q=>measureServingStage('retrievalMs',()=>o.conversations.recall(conversation,q)),
                {chat,analysis:route.kind==='analysis',humor:o.humor,joke:request.joke,botAuthorId,replyTo:m.reply_to_message?String(m.reply_to_message.message_id):undefined,
                  replySource,signal:o.signal,image:image?this.imageInput(image):undefined});
            }
            const retrieval=response.retrieval as {model?:string;modelReason?:string;tools?:string[]}|undefined;
            const usage=response.usage as {calls:number;estimatedUsd:number;unpricedCalls:number}|undefined;
            const routing={route:route.kind,...(image?{media:'image'}:{}),tools:retrieval?.tools,model:usage?.calls?(retrieval?.model??process.env.ANTHROPIC_MODEL):null,
              reason:retrieval?.modelReason,ms:Math.round(performance.now()-started),calls:usage?.calls,
              usd:usage?.unpricedCalls?null:usage?.estimatedUsd};
            response.retrieval={...retrieval,routing};
            o.log?.(JSON.stringify({event:'group_route',...routing}));
            if(o.queued)o.signal?.throwIfAborted();
            await o.conversations.complete(conversation,id,response);text=telegramAnswer(response);speak=speakable;memeSpec=(response.retrieval as {meme?:unknown}|undefined)?.meme;
            if(route.kind==='summary'&&!m.sender_chat)sample=summarySample(response,owner);
          }catch(error){if(o.queued&&o.signal?.aborted)throw error;noteServingFailure('generation');await o.conversations.fail(conversation,id);
            const code=(error as Error)?.message,imageError=Object.hasOwn(imageErrors,code)?imageErrors[code]:undefined;
            o.log?.(imageError||/^MODEL_[A-Z0-9_]+$/.test(code)?'Group response failed: '+code:'Group response generation failed');
            text=imageError??(code==='MODEL_HTTP_401'||code==='MODEL_NOT_CONFIGURED'?'Модель сейчас недоступна. Администратору нужно проверить ключ доступа.':
              code==='MODEL_UNVERIFIED_SUMMARY'?'Не смог подтвердить итоги по сообщениям. Попробуй сузить тему командой /summary.':
              code==='MODEL_OUTPUT_LIMIT'?'Получилась слишком длинная простыня. Давай разобьём: про кого из ребят пошутить сначала?':'Я подвис. Попробуй позвать меня ещё раз через минуту.');}
        }
      }
    }
    let voice:Uint8Array|undefined,photo:Uint8Array|undefined;
    if(memeSpec)try{if(!o.api.sendPhoto)throw new Error('PHOTO_UNAVAILABLE');photo=await renderMeme(memeSpec);}catch{o.log?.('Meme rendering unavailable; delivering saved caption');}
    const mode=await o.state.voiceMode(bot,String(m.chat.id),String(m.message_thread_id||0),String(m.from!.id));
    if(speak&&(request.voice||mode==='on'||mode==='auto'&&!!m.voice)){
      try{if(!o.speech||!o.api.sendVoice)throw new Error('SPEECH_UNAVAILABLE');await o.api.call('sendChatAction',{chat_id:m.chat.id,action:'record_voice'},o.signal).catch(()=>{});voice=await traced('speech.synthesize',{text},()=>o.speech!.synthesize(text,o.signal));}
      catch{o.log?.('Voice synthesis unavailable; delivering saved text');text+='\n\nОзвучка сейчас недоступна — отвечаю текстом.';}
    }
    if(o.queued)o.signal?.throwIfAborted();
    await o.state.prepare(bot,update.update_id,text,voice,photo,sample);await this.deliver(update);
  }
  private imageInput(image:ImageAttachment):ImageInput{
    const {api,signal}=this.options;
    return {caption:image.caption,load:async()=>{
      if(image.tooLarge)throw new Error('IMAGE_TOO_LARGE');
      try{
        if(!api.downloadImage)throw new Error('IMAGE_DOWNLOAD_FAILED');
        return await traced('telegram.download-image',{},()=>api.downloadImage!(image.fileId,signal));
      }catch(error){
        if(signal?.aborted||(error as Error).message==='IMAGE_TOO_LARGE')throw error;
        throw new Error('IMAGE_DOWNLOAD_FAILED');
      }
    }};
  }
  private async recognize(message:TelegramMessage){
    const o=this.options,v=message.voice;if(!v)throw new Error('EMPTY_AUDIO');
    if(v.duration>MAX_VOICE_SECONDS)throw new Error('VOICE_TOO_LONG');if(v.file_size&&v.file_size>MAX_VOICE_BYTES)throw new Error('VOICE_TOO_LARGE');
    const cached=await o.state.transcript(String(o.identity.id),String(message.chat.id),String(message.message_id));if(cached)return cached;
    if(!o.speech||!o.api.downloadVoice)throw new Error('SPEECH_UNAVAILABLE');
    const audio=await traced('telegram.download-voice',{bytes:v.file_size},()=>o.api.downloadVoice!(v.file_id,o.signal));
    const text=await traced('speech.transcribe',{bytes:audio.length},()=>o.speech!.transcribe(audio,o.signal));
    await o.state.saveTranscript(String(o.identity.id),String(message.chat.id),String(message.message_id),text);return text;
  }
  private async replySource(message:TelegramMessage):Promise<Chunk|undefined>{
    const o=this.options,reply=message.reply_to_message;if(!reply||reply.chat&&reply.chat.id!==message.chat.id)return;
    let text=reply.text||reply.caption||await o.state.transcript(String(o.identity.id),String(message.chat.id),String(reply.message_id));
    if(!text&&reply.voice)try{text=await this.recognize({...message,...reply,date:reply.date||message.date});}catch{o.log?.('Quoted voice unavailable; using stored thread context');}
    if(!text)return;
    const chat=telegramSourceChat(message.chat.id,message.chat.type),author=[reply.from?.first_name,reply.from?.last_name].filter(Boolean).join(' ')||reply.from?.username||'Участник';
    return {id:createHash('sha256').update('reply:'+chat+':'+reply.message_id).digest('hex'),title:'Сообщение, на которое ответили',content:text,metadata:{chat,messageId:String(reply.message_id),author,authorId:reply.from?'user'+reply.from.id:'',replyTo:String(reply.reply_to_message?.message_id||''),date:reply.date?new Date(reply.date*1000).toISOString():''}};
  }
  private async importHistory(message:TelegramMessage){
    const o=this.options,file=message.document!;
    if(!/\.json$/i.test(file.file_name||'')&&file.mime_type!=='application/json')return 'Для старого лора нужен JSON-экспорт группы: файл result.json из Telegram Desktop.';
    if(file.file_size&&file.file_size>20*1024*1024)return 'Этот JSON больше 20 МБ — через обычного бота его не скачать. Такой архив можно загрузить с компьютера.';
    try{
      if(!message.from)return 'Экспорт может загрузить администратор группы.';
      const member=await o.api.call<{status:string}>('getChatMember',{chat_id:message.chat.id,user_id:message.from.id},o.signal);
      if(!['creator','administrator'].includes(member.status))return 'Чтобы никто не подменил лор, JSON-экспорт может загрузить владелец или администратор этой группы.';
      if(!o.api.downloadJson)return 'Загрузка файлов пока недоступна.';
      const data=await o.api.downloadJson(file.file_id,o.signal) as any;
      const chat=telegramSourceChat(message.chat.id,message.chat.type),raw=String(data?.id||'');
      if(raw!==chat&&raw!==String(message.chat.id))return 'Это экспорт другого чата. Пришли JSON именно этой группы — чужую переписку я сюда не подмешиваю.';
      const docs=groupHistoryDocuments(data,message.chat.id,message.chat.type);
      if(!docs.length)return 'В экспорте не нашёл текстовых сообщений. Выбери JSON-экспорт переписки в Telegram Desktop.';
      for(let i=0;i<docs.length;i+=100)await o.store.enqueue(docs.slice(i,i+100).map(d=>documentSchema.parse(d)));
      return `Принял ${docs.length.toLocaleString('ru-RU')} сообщений из «${String(data.name||message.chat.title||'нашей группы').slice(0,200)}». Загружаю старый лор в память. Большому архиву потребуется немного времени — потом зови меня через @${o.identity.username}.`;
    }catch(error){o.log?.('Telegram group export import failed');return (error as Error).message==='TELEGRAM_FILE_TOO_LARGE'?'Архив больше 20 МБ. Его нужно загрузить с компьютера.':'Не смог прочитать экспорт. Нужен JSON из Telegram Desktop и права администратора группы. Попробуй отправить файл ещё раз.';}
  }
  private async deliver(update:TelegramUpdate){return traced('telegram.deliver',{updateId:update.update_id},()=>this.deliverSaved(update));}
  private async deliverSaved(update:TelegramUpdate){const o=this.options,m=update.message!,bot=String(o.identity.id);if(o.signal?.aborted)throw new Error('TELEGRAM_STOPPED');
    const delivery=await o.state.delivery(bot,update.update_id);if(!delivery||!await o.state.claim(bot,update.update_id))return;
    try{
      const common={chat_id:m.chat.id,reply_parameters:{message_id:m.message_id,allow_sending_without_reply:true},...(m.message_thread_id?{message_thread_id:m.message_thread_id}:{})};
      const {photo,voice}=delivery;
      const sent=await measureServingStage('deliveryMs',()=>
        photo&&o.api.sendPhoto?o.api.sendPhoto({...common,caption:('Пародия по лору компании\n\n'+delivery.text).slice(0,1000)},photo,o.signal):
        voice&&o.api.sendVoice?o.api.sendVoice({...common,caption:delivery.text.slice(0,1000)},voice,o.signal):
        o.api.call<SentMessage>('sendMessage',{...common,text:delivery.text,link_preview_options:{is_disabled:true},
          ...(delivery.rateable?{reply_markup:summaryKeyboard(update.update_id)}:{})},o.signal));
      await o.state.sent(bot,update.update_id,Number.isSafeInteger(sent?.message_id)?sent.message_id:undefined);
      if(Number.isSafeInteger(sent?.message_id)){
        const doc=telegramDocument({...m,message_id:sent.message_id,date:sent.date||Math.floor(Date.now()/1000),from:{id:o.identity.id,first_name:o.identity.username},text:delivery.text,voice:undefined,caption:undefined});
        if(doc)await o.store.enqueue([doc]).catch(()=>o.log?.('Bot reply archive update failed'));
      }
    }
    catch(e){const safe=e instanceof TelegramError&&e.status===429||e instanceof TelegramNetworkError&&e.retrySafe;
      if(safe){await o.state.retry(bot,update.update_id);noteServingFailure('deliveryRetry');}
      o.log?.(safe?'Telegram reply not sent; queued for safe delivery retry':e instanceof TelegramError?'Telegram reply failed: '+e.message:'Telegram reply delivery is uncertain; automatic duplicate prevented');
      if(o.queued){
        if(safe)throw new InboxRetryAt(Date.now()+(e instanceof TelegramError?e.retryAfter:5)*1000);
        throw new InboxTerminal();
      }
      throw e;}
  }
}
export async function startTelegramBot(options:{token:string;groups:string[];humor:'light'|'off';store:Store;conversations:Conversations;generation:GroupResponder;state:TelegramState;inbox?:PostgresTelegramInbox;log:(message:string)=>void;memory?:LoreMemory;speech?:Speech;reminders?:Pick<ReminderBook,'draft'|'command'>;memes?:Pick<MemeGenerator,'generate'>}){
  const control=new AbortController(),lost=new AbortController(),api=new TelegramApi(options.token);
  const identity=await api.call<BotIdentity>('getMe'),hook=await api.call<{url?:string}>('getWebhookInfo');
  if(hook.url)throw new Error('TELEGRAM_WEBHOOK_ALREADY_CONFIGURED');
  const botId=String(identity.id),groups=new Set(options.groups);
  await options.state.acquire(botId,()=>{lost.abort();control.abort();});
  const bot=new TelegramGroupBot({...options,identity,api,groups,signal:control.signal});
  const workers=options.inbox?(['ai','ai','fast'] as const).map(kind=>runInboxWorker({
    inbox:options.inbox!,bot:botId,kind,stop:control.signal,lost:lost.signal,log:options.log,
    process:(update,signal)=>new TelegramGroupBot({...options,identity,api,groups,signal,queued:true}).process(update)
  })):[];
  options.log('Telegram group bot connected: @'+identity.username);
  const polling=(async()=>{while(!control.signal.aborted){try{
    const offset=await options.state.offset(botId);
    const updates=await api.call<unknown[]>('getUpdates',{offset,timeout:25,limit:100,allowed_updates:['message','callback_query']},control.signal);
    if(options.inbox){
      const {items,next}=telegramInboxBatch(updates,offset,identity,groups);
      if(next>offset&&!lost.signal.aborted)await options.inbox.accept(botId,items,next);
      continue;
    }
    for(const raw of updates){if(control.signal.aborted)break;const parsed=telegramUpdateSchema.safeParse(raw);
      if(!parsed.success){const id=(raw as any)?.update_id;if(Number.isSafeInteger(id)&&id>=0){await options.state.checkpoint(String(identity.id),id+1);options.log('Skipped unsupported Telegram update');}continue;}
      await bot.process(parsed.data);await options.state.checkpoint(String(identity.id),parsed.data.update_id+1);
    }
  }catch(e){if(control.signal.aborted)break;options.log(e instanceof TelegramError?e.message:'Telegram processing interrupted; will retry');
    await delay((e instanceof TelegramError?e.retryAfter:5)*1000,undefined,{signal:control.signal}).catch(()=>{});
  }}})();
  const done=Promise.all([polling,...workers]).then(()=>{});
  return {identity,done,stop:async()=>{control.abort();await done;await options.state.close();}};
}
