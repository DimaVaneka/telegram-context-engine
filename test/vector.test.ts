import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.js';
import {chunkDocuments,telegramDocuments} from '../src/domain.js';
import {HttpEmbedder,EMBEDDING_MODEL,reciprocalRankFusion,type Embedder} from '../src/embeddings.js';

const vec=(axis:number)=>Array.from({length:256},(_,i)=>Number(i===axis));
const embedder:Embedder={model:EMBEDDING_MODEL,async embed(texts){return texts.map(text=>vec(/университет|стаж|профессиональн|карьер/i.test(text)?0:1));}};

test('Telegram identity enrichment preserves legacy job/chunk IDs and separates identical display names',async()=>{
  const legacy={title:'Chat · Никита · 2020',text:'После университета стажировался.',metadata:{chat:'1',author:'Никита',messageId:'1',date:'2020-01-01'}};
  const store=new MemoryStore();const first=await store.enqueue([legacy]);await store.work();
  const original=chunkDocuments([legacy])[0];
  const enriched={...legacy,source:{authorId:'user1'}};
  assert.equal(chunkDocuments([enriched])[0].id,original.id);
  assert.equal((await store.enqueue([enriched])).id,first.id);assert.equal((await store.job(first.id))?.status,'done');
  await store.enqueue([{...legacy,text:'Разрабатываю iOS.',metadata:{...legacy.metadata,messageId:'2'},source:{authorId:'user2'}}]);await store.work();
  assert.equal((await store.fetch(original.id))?.metadata.authorId,'user1');
  const authors=await store.authors('Никита',10);assert.equal(authors.length,2);assert.deepEqual(new Set(authors.map(a=>a.authorId)),new Set(['user1','user2']));
  assert.equal((await store.search('',10,{authorId:'user1'})).length,1);
  assert.equal((await store.search('iOS',10,{authorId:'user1'})).length,0);
  assert.equal((await store.search('',10,{authorId:'user2'}))[0].content,'Разрабатываю iOS.');
});

test('Telegram parser retains stable sender identity and forwarded attribution outside content identity',()=>{
  const docs=telegramDocuments({id:1,name:'Chat',messages:[{type:'message',id:10,from:'Никита',from_id:'user123',forwarded_from:'Other person',text:'Пересланный рассказ.'}]});
  assert.deepEqual(docs[0].source,{authorId:'user123',forwardedFrom:'Other person'});
  const chunk=chunkDocuments(docs)[0];assert.equal(chunk.metadata.authorId,'user123');assert.equal(chunk.metadata.forwardedFrom,'Other person');
  const {source,...legacy}=docs[0];assert.equal(chunk.id,chunkDocuments([legacy])[0].id);
});

test('semantic search finds a paraphrase missed by words and preserves author/chat filters',async()=>{
  const store=new MemoryStore(embedder);await store.enqueue([
    {title:'One',text:'После университета стажировался.',metadata:{chat:'one',messageId:'1',author:'Никита'},source:{authorId:'user1'}},
    {title:'Other account',text:'После университета стажировался в другом месте.',metadata:{chat:'one',messageId:'2',author:'Никита'},source:{authorId:'user2'}},
    {title:'Other chat',text:'После университета стажировался ещё где-то.',metadata:{chat:'two',messageId:'1',author:'Никита'},source:{authorId:'user1'}},
    {title:'Unrelated',text:'Docker container port.',metadata:{chat:'one',messageId:'3',author:'Other'},source:{authorId:'user3'}},
  ]);await store.work();assert.equal((await store.retrievalStatus()).pending,4);
  assert.equal(await store.indexBatch(),4);assert.equal((await store.retrievalStatus()).pending,0);
  const query='Начало профессионального пути';
  assert.deepEqual(await store.search(query,5,{mode:'keyword'}),[]);
  const found=await store.search(query,5,{mode:'semantic',authorId:'user1',chat:'one'});
  assert.equal(found.length,1);assert.equal(found[0].title,'One');
  assert.match((await store.search(query,1,{mode:'hybrid'}))[0].content,/университета/);
  assert.equal(await store.indexBatch(),0);
});

test('failed embedding batches remain pending, zero vectors are skipped, keyword fallback is explicit',async()=>{
  let fails=true;const local:Embedder={model:EMBEDDING_MODEL,async embed(texts){if(fails)throw new Error('Offline');return texts.map(()=>Array(256).fill(0));}};
  const store=new MemoryStore(local);await store.enqueue([{title:'Sample',text:'Docker',metadata:{}}]);await store.work();
  await assert.rejects(store.indexBatch(),/EMBEDDING_INDEX_FAILED/);assert.equal((await store.retrievalStatus()).pending,1);
  assert.equal((await store.search('Docker',5)).length,1);assert.ok((await store.retrievalStatus()).error);
  fails=false;await store.indexBatch();assert.equal((await store.retrievalStatus()).skipped,1);assert.equal((await store.retrievalStatus()).pending,0);
  assert.deepEqual(await store.search('unknown',5,{mode:'semantic'}),[]);
  await assert.rejects(new MemoryStore().search('question',5,{mode:'semantic'}),/SEMANTIC_SEARCH_UNAVAILABLE/);
});

test('fusion promotes a source supported by both searches and never duplicates IDs',()=>{
  const results=reciprocalRankFusion([[{id:'a'},{id:'shared'},{id:'shared'}],[{id:'b'},{id:'shared'}]],5);
  assert.equal(results[0].id,'shared');assert.equal(new Set(results.map(r=>r.id)).size,results.length);
});

test('embedding client rejects mismatched models/dimensions and splits bounded batches',async t=>{
  let bad=true;const sizes:number[]=[];
  t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>{
    const texts=JSON.parse(String(options?.body)).texts;sizes.push(texts.length);
    return new Response(JSON.stringify({model:bad?'different-model':EMBEDDING_MODEL,dimensions:256,vectors:texts.map(()=>vec(0))}));
  });
  const client=new HttpEmbedder('http://local.invalid');await assert.rejects(client.embed(['test']),/INVALID_EMBEDDING_RESPONSE/);
  bad=false;assert.equal((await client.embed(Array(300).fill('test'))).length,300);assert.deepEqual(sizes,[1,256,44]);
});
