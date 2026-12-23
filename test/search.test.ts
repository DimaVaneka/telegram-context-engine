import {test} from 'node:test';
import assert from 'node:assert/strict';
import {searchTerms} from '../src/search.js';
import {MemoryStore} from '../src/store.js';

test('natural questions keep topic terms and discard question wording',()=>{
  assert.deepEqual(searchTerms('Как зарабатывать деньги хорошо?'),['зарабатывать','деньги']);
  assert.deepEqual(searchTerms('Расскажи, пожалуйста, про Docker и Docker!'),['docker']);
  assert.deepEqual(searchTerms('Как это вообще?'),[]);
});

test('retrieval prefers all topic terms, allows partial matches, and rejects unrelated sources',async()=>{
  const store=new MemoryStore();
  await store.enqueue([
    {title:'One term',text:'деньги',metadata:{}},
    {title:'Both terms',text:'Как зарабатывать деньги',metadata:{}},
    {title:'Unrelated',text:'RabbitMQ prefetch',metadata:{}},
  ]);await store.work();
  assert.deepEqual((await store.search('как зарабатывать деньги хорошо',5)).map(s=>s.title),['Both terms','One term']);
  assert.deepEqual(await store.search('как это вообще',5),[]);
  assert.deepEqual(await store.search('несуществующееслово',5),[]);
});
