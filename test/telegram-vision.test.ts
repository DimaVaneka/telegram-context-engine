import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {GroupChat} from '../src/group-chat.js';
import {MemoryConversations} from '../src/conversations.js';
import {MemoryStore} from '../src/store.js';
import {MemoryTelegramState} from '../src/telegram-state.js';
import {TelegramApi,TelegramError,TelegramGroupBot,telegramInboxBatch,telegramDocument,telegramUpdateSchema,type TelegramTransport} from '../src/telegram.js';
import {InboxRetryAt} from '../src/telegram-inbox.js';
import {MAX_IMAGE_BYTES} from '../src/vision.js';
import {traceData} from '../src/observability.js';

const identity={id:999,username:'TestBot'},groups=new Set(['-100123']);
const chat={id:-100123,type:'supergroup'};
const photo=[{file_id:'telegram-small',width:320,height:200},{file_id:'telegram-large',width:2000,height:1000}];
function update(id:number,fields:Record<string,unknown>,scope=chat){
  return telegramUpdateSchema.parse({update_id:id,message:{message_id:id,date:1796394000,chat:scope,from:{id:5},...fields}});
}
function configure(t:TestContext){
  for(const [key,value] of Object.entries({ANTHROPIC_API_KEY:'fake',ANTHROPIC_MODEL:'claude-haiku-5-5'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
}
function reply(value:unknown){
  return Response.json({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify(value)}],usage:{input_tokens:100,output_tokens:20}});
}

test('only addressed image requests use an AI worker, including photos and image files in replies',()=>{
  const {items,next}=telegramInboxBatch([
    update(10,{photo,caption:'Обычное фото'}),
    update(11,{photo,caption:'@TestBot'}),
    update(12,{text:'/ask@TestBot Что на скриншоте?',reply_to_message:{message_id:5,photo}}),
    update(13,{text:'Что за картинка?',reply_to_message:{message_id:5,photo}}),
    update(14,{caption:'@TestBot объясни',document:{file_id:'png',file_name:'shot.png'}}),
    update(15,{photo,caption:'/stats@TestBot неделя'}),
    update(16,{photo,caption:'@TestBot объясни'},{id:-100456,type:'supergroup'}),
  ],0,identity,groups);
  assert.deepEqual(items.map(item=>[item.payload.update_id,item.kind]),[
    [10,'archive'],[11,'ai'],[12,'ai'],[13,'archive'],[14,'ai'],[15,'fast']
  ]);
  assert.equal(next,17);
});

test('quoted screenshot searches the group archive and a delivery retry reuses both model calls',async t=>{
  configure(t);
  const store=new MemoryStore(),state=new MemoryTelegramState(),conversations=new MemoryConversations();
  const screenshot=await sharp({create:{width:2000,height:1000,channels:3,background:'orange'}}).png().toBuffer();
  const request=update(20,{text:'@TestBot объясни мем по-нашему',reply_to_message:{message_id:19,photo,caption:'Чей-то мем',chat}});
  const old='Оранжевый зонт забыли у кафе «Маяк». Вера вернулась за ним в ливень.';
  await store.enqueue([
    {title:'Старая история',text:old,metadata:{chat:'123',messageId:'1',date:'2020-01-01'}},
    {title:'Другая группа',text:'Оранжевый зонт кафе чужой секрет',metadata:{chat:'456',messageId:'1',date:'2020-01-01'}},
    ...Array.from({length:42},(_,i)=>({title:'Учебный чат',text:'Проверка канала '+i,metadata:{chat:'123',messageId:''+(100+i),date:'2026-01-01'}}))
  ]);
  await store.enqueue([telegramDocument(request.message!)!]);
  await store.work();
  let downloads=0,sends=0,modelCalls=0;
  const api:TelegramTransport={
    async downloadImage(id){downloads++;assert.equal(id,'telegram-large');return screenshot;},
    async call<T>(method:string,body?:Record<string,unknown>){
      if(method==='sendMessage'){
        sends++;
        if(sends===1)throw new TelegramError(429,1);
        assert.match(String(body?.text),/Вера.*зонт/);
        assert.deepEqual(body?.reply_parameters,{message_id:20,allow_sending_without_reply:true});
        return {message_id:201} as T;
      }
      return {} as T;
    }
  };
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://api.anthropic.com/v1/messages');
    const body=JSON.parse(String(init.body)),message=body.messages[0];
    modelCalls++;
    if(modelCalls===1){
      const source=message.content[0].source;
      assert.equal(source.media_type,'image/jpeg');
      assert.equal(body.output_config.format.schema.properties.keywords.maxItems,undefined);
      const image=await sharp(Buffer.from(source.data,'base64')).metadata();
      assert.equal(image.width,1568);
      assert.equal(image.format,'jpeg');
      assert.ok(!JSON.stringify(traceData(body)).includes(source.data.slice(0,100)));
      return reply({description:'Оранжевый зонт возле кафе',visibleText:'Маяк',keywords:['оранжевый','зонт','Маяк']});
    }
    const prompt=JSON.parse(message.content);
    assert.ok(prompt.lore.some((item:{text:string})=>item.text===old));
    assert.ok(!message.content.includes('чужой секрет'));
    assert.equal(prompt.visual.visibleText,'Маяк');
    return reply({answer:'Это как тогда, когда Вера вернулась за зонтом к Маяку.'});
  });
  const bot=new TelegramGroupBot({identity,groups,humor:'light',store,state,conversations,generation:new GroupChat(store),api,queued:true});
  await assert.rejects(bot.process(request),InboxRetryAt);
  await bot.process(request);
  await bot.process(request);
  await bot.process(update(21,{photo}));
  await bot.process(update(22,{photo,caption:'@TestBot опиши'},{id:-100456,type:'supergroup'}));
  assert.equal(downloads,1);
  assert.equal(sends,2);
  assert.equal(modelCalls,2);
  assert.equal((await store.usage()).calls,2);
});

test('image size and format errors send a useful message without calling the model',async t=>{
  const store=new MemoryStore(),state=new MemoryTelegramState(),conversations=new MemoryConversations();
  const oversized=update(30,{caption:'@TestBot глянь',document:{file_id:'huge',file_size:MAX_IMAGE_BYTES+1,mime_type:'image/png'}});
  const invalid=update(31,{caption:'@TestBot глянь',photo});
  await store.enqueue([telegramDocument(oversized.message!)!]);
  await store.enqueue([telegramDocument(invalid.message!)!]);
  await store.work();
  const sent:string[]=[];let downloads=0;
  const api:TelegramTransport={
    async downloadImage(){downloads++;return Buffer.from('<svg></svg>');},
    async call<T>(method:string,body?:Record<string,unknown>){
      if(method==='sendMessage')sent.push(String(body?.text));
      return {} as T;
    }
  };
  const upstream=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected API request');});
  const bot=new TelegramGroupBot({identity,groups,humor:'light',store,state,conversations,generation:new GroupChat(store),api,queued:true});
  await bot.process(oversized);
  await bot.process(invalid);
  assert.match(sent[0],/до 8 МБ/);
  assert.match(sent[1],/JPEG, PNG/);
  assert.equal(downloads,1);
  assert.equal(upstream.mock.callCount(),0);
});

test('Telegram image download bounds the streamed body and rejects paths outside the file endpoint',async t=>{
  const token='999999:fake-test-token',api=new TelegramApi(token);
  let path='photos/file_1.jpg',fileRequests=0,cancelled=false;
  t.mock.method(globalThis,'fetch',async(url:string,options:RequestInit)=>{
    if(url.endsWith('/getFile'))return Response.json({ok:true,result:{file_path:path}});
    fileRequests++;
    assert.ok(url.endsWith('/photos/file_1.jpg'));
    assert.equal(options.redirect,'error');
    return new Response(new ReadableStream({
      start(controller){controller.enqueue(new Uint8Array(MAX_IMAGE_BYTES+1));},
      cancel(){cancelled=true;}
    }));
  });
  await assert.rejects(api.downloadImage('image'),/IMAGE_TOO_LARGE/);
  assert.equal(cancelled,true);
  path='../outside';
  await assert.rejects(api.downloadImage('image'),/TELEGRAM_FILE_INVALID/);
  assert.equal(fileRequests,1);
});
