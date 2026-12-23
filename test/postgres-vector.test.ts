import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {PostgresStore} from '../src/store.js';
import {HttpEmbedder} from '../src/embeddings.js';
import {chunkDocuments} from '../src/domain.js';
import {usageEvent} from '../src/usage.js';

test('PostgreSQL vectors, stable identities, author filters and resumable indexing work together',
  {skip:!process.env.VECTOR_TEST_DATABASE_URL||!process.env.EMBEDDING_URL},async()=>{
  const schema='test_vector_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:process.env.VECTOR_TEST_DATABASE_URL});await admin.connect();
  const url=new URL(process.env.VECTOR_TEST_DATABASE_URL!);url.searchParams.set('options','-csearch_path='+schema+',public');
  const embedder=new HttpEmbedder(process.env.EMBEDDING_URL!);let store=new PostgresStore(url.href,embedder);
  try{
    await admin.query('CREATE SCHEMA '+schema);await store.init();assert.equal((await store.stats()).chunks,0);
    const legacy={title:'One · Никита',text:'После университета устроился стажёром.',metadata:{chat:'one',messageId:'1',author:'Никита',date:'2020-01-01'}};
    const job=await store.enqueue([legacy]);await store.work();const id=chunkDocuments([legacy])[0].id;
    const duplicate=await store.enqueue([{...legacy,source:{authorId:'user1'}}]);assert.equal(duplicate.id,job.id);assert.equal(duplicate.status,'done');
    await store.enqueue([
      {title:'One · Никита',text:'Разрабатываю мобильные приложения.',metadata:{chat:'one',messageId:'2',replyTo:'1',author:'Никита',date:'2021-01-01'},source:{authorId:'user2'}},
      {title:'Two · Никита',text:'Работаю в другом чате.',metadata:{chat:'two',messageId:'1',replyTo:'1',author:'Никита',date:'2022-01-01'},source:{authorId:'user1'}},
      {title:'One · Renamed',text:'Потом стал тимлидом.',metadata:{chat:'one',messageId:'3',author:'Renamed',date:'2023-01-01'},source:{authorId:'user1'}},
    ]);await store.work();assert.equal((await store.stats()).chunks,4);
    assert.equal((await store.fetch(id))?.metadata.authorId,'user1');
    assert.equal((await store.authors('Никита',12)).length,3);
    assert.equal((await store.search('',10,{authorId:'user1',chat:'one'})).length,2);
    assert.equal((await store.search('',1,{authorId:'user1',chat:'one',order:'newest'}))[0].metadata.messageId,'3');
    const thread=await store.related(id,10);assert.equal(thread.length,2);assert.ok(thread.every(c=>c.metadata.chat==='one'));
    assert.equal(await store.indexBatch(2),2);assert.equal((await store.retrievalStatus()).pending,2);
    const event=usageEvent('anthropic','claude-haiku-5-5',{input_tokens:1000,output_tokens:100});await store.recordUsage(event);
    await store.close();store=new PostgresStore(url.href,embedder);
    assert.equal((await store.retrievalStatus()).pending,2);assert.equal((await store.usage()).calls,1);
    await store.indexBatch(256);assert.equal((await store.retrievalStatus()).pending,0);
    const results=await store.search('Как начиналась профессиональная карьера?',5,{mode:'semantic',authorId:'user1',chat:'one'});
    assert.ok(results.some(c=>c.id===id));assert.ok(results.every(c=>c.metadata.authorId==='user1'&&c.metadata.chat==='one'));
    assert.ok(results.every(c=>!('embedding' in c)));
    assert.equal((await store.search('мобильные',5,{mode:'keyword',authorId:'user1'})).length,0);
    assert.ok((await store.search('начало карьеры',5,{mode:'hybrid',authorId:'user1'})).length>0);
  }finally{await store.close();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
