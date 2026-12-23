import {parseArgs} from 'node:util';
import pg from 'pg';
import {printServingReport,readServingReport} from './serving-report.js';

async function main(){
  const usage='npm run report:serving -- [--hours 24] [--json]';
  let hours:number,json:boolean;
  try{
    const {values}=parseArgs({options:{hours:{type:'string',default:'24'},json:{type:'boolean',default:false},
      help:{type:'boolean',short:'h',default:false}}});
    if(values.help){console.log(usage);return;}
    hours=Number(values.hours);
    if(!/^\d+$/.test(values.hours)||hours<1||hours>720)throw new Error('INVALID_HOURS');
    json=values.json;
  }catch{throw new Error(`Укажите число часов от 1 до 720. ${usage}`);}
  if(!process.env.DATABASE_URL)throw new Error('Задайте DATABASE_URL или выполните команду в контейнере group-bot.');
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:5000,statement_timeout:15000});
  try{
    const report=await readServingReport(pool,hours);
    if(json)console.log(JSON.stringify(report,null,2));
    else printServingReport(report);
  }catch(error){
    const code=(error as {code?:string})?.code;
    throw new Error(code==='42P01'||code==='42703'
      ?'Таблицы отчёта ещё не готовы. Запустите обновлённого бота с PostgreSQL.'
      :'Не удалось прочитать отчёт из PostgreSQL.');
  }finally{await pool.end();}
}

try{await main();}
catch(error){console.error((error as Error).message);process.exitCode=1;}
