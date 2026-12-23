import {mkdir,writeFile} from 'node:fs/promises';
import {runServingBatch,withInboxFixture} from './serving-evaluation.js';

const url=process.env.CHAT_TEST_DATABASE_URL??process.env.DATABASE_URL;
if(!url)throw new Error('Для проверки очереди задайте CHAT_TEST_DATABASE_URL с PostgreSQL.');
const report=await withInboxFixture(url,async({inbox})=>{
  const simulatedModelMs=300;
  const serial=await runServingBatch(inbox,1,simulatedModelMs);
  const parallel=await runServingBatch(inbox,2,simulatedModelMs);
  return {simulatedModelMs,serial,parallel};
});
await mkdir('data',{recursive:true});
const path='data/serving-eval-'+Date.now()+'.json';
await writeFile(path,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({path,...report}));
if([report.serial,report.parallel].some(r=>r.delivered!==r.requests||r.calls!==r.requests||r.failed||r.outOfOrder.length)||
  report.parallel.peak!==2)process.exitCode=1;
