import {test} from 'node:test';
import assert from 'node:assert/strict';
import {usageEvent,summarizeUsage} from '../src/usage.js';
import {MemoryStore} from '../src/store.js';
import {anthropicMessage} from '../src/anthropic.js';

test('Haiku estimate includes every token category and the long-context threshold',()=>{
  const raw={input_tokens:1000,output_tokens:100,cache_read_input_tokens:200,cache_creation_input_tokens:300,cache_creation:{ephemeral_5m_input_tokens:100,ephemeral_1h_input_tokens:200}};
  const usage=usageEvent('anthropic','claude-haiku-5-5',raw);
  assert.ok(Math.abs(usage.estimatedUsd!-0.0002045)<1e-12);
  assert.equal(usageEvent('anthropic','claude-haiku-5-5',{input_tokens:100000,output_tokens:0}).estimatedUsd,0.01);
  assert.equal(usageEvent('anthropic','claude-haiku-5-5',{input_tokens:100001,output_tokens:0}).estimatedUsd,0.0500005);
});
test('unknown tariffs and missing usage stay unknown; duplicate events are not counted twice',async()=>{
  const unknown=usageEvent('anthropic','future-model',{input_tokens:100,output_tokens:10});assert.equal(unknown.estimatedUsd,null);
  const missing=usageEvent('anthropic','claude-haiku-5-5',undefined);assert.equal(missing.inputTokens,null);assert.equal(missing.estimatedUsd,null);
  assert.equal(usageEvent('anthropic','claude-haiku-5-5',{input_tokens:100,output_tokens:10,cache_creation_input_tokens:100}).estimatedUsd,null);
  const store=new MemoryStore();await store.recordUsage(unknown);await store.recordUsage(unknown);await store.recordUsage(missing);
  assert.deepEqual(await store.usage(),summarizeUsage([unknown,missing]));assert.equal((await store.usage()).calls,2);
  assert.equal((await store.usage()).unmeteredCalls,1);
});
test('network failures and non-JSON errors are recorded as unknown costs instead of zero',async t=>{
  const saved=[process.env.ANTHROPIC_API_KEY,process.env.ANTHROPIC_MODEL];
  t.after(()=>{for(const [i,key]of ['ANTHROPIC_API_KEY','ANTHROPIC_MODEL'].entries()){if(saved[i]===undefined)delete process.env[key];else process.env[key]=saved[i];}});
  process.env.ANTHROPIC_API_KEY='test';process.env.ANTHROPIC_MODEL='claude-haiku-5-5';
  let call=0;const events:any[]=[];
  t.mock.method(globalThis,'fetch',async()=>{if(call++===0)throw new Error('Network failed');return new Response('Unavailable',{status:503});});
  await assert.rejects(anthropicMessage({},async e=>{events.push(e);}),/Network failed/);
  await assert.rejects(anthropicMessage({},async e=>{events.push(e);}),/MODEL_HTTP_503/);
  assert.equal(events.length,2);assert.ok(events.every(e=>e.estimatedUsd===null&&e.inputTokens===null));
});
