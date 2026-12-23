import {randomInt} from 'node:crypto';
import {readFile,mkdir,writeFile,readdir} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {stdin,stdout} from 'node:process';
import {summaryCases} from './summary-evaluation.js';
import {summaryVersion,type Decision} from './summary.js';

type ReportRow={id:string;answer?:string;error?:string;decisions:Decision[];ms:number};
type Trial={id:string;assisted:boolean;accepted:boolean;correct:boolean;humanMs:number;modelMs:number};
function shuffle<T>(list:T[]){
  for(let i=list.length-1;i>0;i--){
    const j=randomInt(i+1);
    [list[i],list[j]]=[list[j],list[i]];
  }
  return list;
}
function stats(trials:Trial[]){
  const median=(xs:number[])=>{
    xs.sort((a,b)=>a-b);
    return Math.round((xs[Math.floor(xs.length/2)]+xs[Math.floor((xs.length-1)/2)])/2);
  };
  return {cases:trials.length,correct:trials.filter(t=>t.correct).length,
    medianHumanMs:median(trials.map(t=>t.humanMs)),medianTotalMs:median(trials.map(t=>t.humanMs+t.modelMs))};
}
const dataset=await summaryCases();
type Report={version:string;rows:ReportRow[]};
const compatibleVersions=new Set<string>(['decisions-v1','decisions-v2',summaryVersion]);
async function selectReport(path?:string){
  if(path)return {path,report:JSON.parse(await readFile(path,'utf8')) as Report};
  const paths:string[]=[];
  for(const dir of ['data','data/summary-reports']){
    for(const name of await readdir(dir).catch(()=>[])){
      if(/^summary-eval-\d+\.json$/.test(name))paths.push(dir+'/'+name);
    }
  }
  let latestCompatible:{path:string;report:Report}|undefined;
  for(const path of paths.sort((a,b)=>b.slice(b.lastIndexOf('/')).localeCompare(a.slice(a.lastIndexOf('/'))))){
    const report=JSON.parse(await readFile(path,'utf8')) as Report;
    if(report.rows.length!==dataset.length)continue;
    if(report.version===summaryVersion)return {path,report};
    if(compatibleVersions.has(report.version))latestCompatible??={path,report};
  }
  if(latestCompatible)return latestCompatible;
  throw new Error('Нужен полный отчёт eval:summary -- --live или путь к отчёту после npm run study:summary --');
}
const {path,report}=await selectReport(process.argv[2]);
if(!compatibleVersions.has(report.version))throw new Error('SUMMARY_VERSION_MISMATCH');
const byId=new Map(report.rows.map(row=>[row.id,row]));
const categories=[...new Set(dataset.map(c=>c.id.split('-')[0]))];
const trials=shuffle(categories.flatMap(category=>{
  // One different example per condition in each category, assigned at random.
  const cases=shuffle(dataset.filter(c=>c.id.startsWith(category+'-')&&byId.has(c.id)));
  return cases.length<2?[]:cases.slice(0,2).map((c,i)=>({c,assisted:i===1}));
}));
if(!trials.length)throw new Error('Нужны хотя бы два примера одной категории из полного отчёта.');
const results:Trial[]=[];
const rl=createInterface({input:stdin,output:stdout});
const ids=(xs:number[])=>[...new Set(xs)].sort((a,b)=>a-b).join(' ')||'0';
try{
  console.log('Отчёт',path);
  console.log('Выбери номера сообщений, подтверждающих действующие договорённости. Включай предложение и подтверждение, если нужны оба.');
  console.log('Вводи номера через пробел или 0, если договорённостей нет. В режиме с подсказкой Enter принимает предложенные номера.');
  await rl.question('Для старта нажми Enter ');
  for(const {c,assisted} of trials){
    const row=byId.get(c.id)!;
    const hint=assisted&&row.answer?ids(row.decisions.filter(d=>d.status===undefined||d.status==='active').flatMap(d=>d.evidence.map(e=>Number(e.messageId)))):undefined;
    const started=performance.now();
    console.log('\n'+(results.length+1)+'/'+trials.length+' · '+(c.topic||'Любая тема'));
    c.messages.forEach(([author,text,reply],i)=>console.log('#'+(i+1)+' '+author+(reply?' → #'+reply:'')+'  '+text));
    if(assisted)console.log(row.answer??'Подсказка недоступна, выбери номера самостоятельно.');
    let answer:string;
    do{
      answer=(await rl.question(hint?'Номера ['+hint+'] > ':'Номера > ')).trim();
      if((!answer&&hint)||answer==='0')break;
      if(/^\d+(\s+\d+)*$/.test(answer)&&answer.split(/\s+/).every(v=>Number(v)>0&&Number(v)<=c.messages.length))break;
      console.log('Нужны номера видимых сообщений через пробел или 0.');
    }while(true);
    const chosen=answer?ids(answer.split(/\s+/).map(Number)):hint;
    results.push({id:c.id,assisted,accepted:!!hint&&!answer,correct:chosen===ids(c.expected.flatMap(e=>e[0])),
      humanMs:Math.round(performance.now()-started),modelMs:assisted?row.ms:0});
  }
}finally{rl.close();}
const assisted=results.filter(t=>t.assisted),manual=results.filter(t=>!t.assisted);
const measures={manual:stats(manual),assisted:stats(assisted),
  hintsAccepted:assisted.filter(t=>t.accepted).length,acceptedCorrect:assisted.filter(t=>t.accepted&&t.correct).length};
const out='data/summary-study-'+Date.now()+'.json';
await mkdir('data',{recursive:true});
await writeFile(out,JSON.stringify({path,measures,results},null,2));
console.table({manual:measures.manual,assisted:measures.assisted});
console.log('Принято подсказок без правок',measures.hintsAccepted,'из них верных',measures.acceptedCorrect,'·',out);
