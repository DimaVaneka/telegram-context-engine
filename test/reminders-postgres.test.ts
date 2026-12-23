import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {Queue} from 'bullmq';
import {ReminderBook} from '../src/reminders.js';
import {MemoryStore} from '../src/store.js';
import {startReminderQueue,deliverTicket} from '../src/reminder-queue.js';

test('confirmed task survives restart and BullMQ delivers only once to the approved topic',{
  skip:!process.env.CHAT_TEST_DATABASE_URL||!process.env.REMINDER_REDIS_HOST,timeout:25000
},async()=>{
  const schema='test_reminders_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:process.env.CHAT_TEST_DATABASE_URL});
  const url=new URL(process.env.CHAT_TEST_DATABASE_URL!);
  url.searchParams.set('options','-csearch_path='+schema+',public');
  await admin.connect();
  let book=new ReminderBook(url.href);
  const host=process.env.REMINDER_REDIS_HOST!,owner={bot:schema,group:'-123',thread:'9',user:'7'};
  const queue=new Queue('telegram-reminders-'+owner.bot,{connection:{host}});
  let worker:ReturnType<typeof startReminderQueue>|undefined;
  try{
    await admin.query('CREATE SCHEMA '+schema);await book.init();
    const draft={kind:'once' as const,due:new Date(Date.now()+3000),body:'Пора на тренировку'};
    const a=await book.draft(owner,12,draft),b=await book.draft(owner,13,draft);
    assert.equal((await book.draft(owner,12,{...draft,body:'Повтор'})).id,a.id);
    assert.deepEqual(await book.pending(owner.bot,[owner.group]),[]);
    for(const override of [{user:'42'},{group:'-321'},{thread:'2'},{bot:'other'}]){
      assert.doesNotMatch(await book.command({...owner,...override},'confirm',a.id),/Запланировано/);
    }
    for(const task of [a,b,a])assert.match(await book.command(owner,'confirm',task.id),/Запланировано/);
    assert.doesNotMatch(await book.command({...owner,user:'88'},'cancel',a.id),/Отменено/);
    assert.equal((await book.pending(owner.bot,[owner.group])).length,2);
    assert.match(await book.command(owner,'reminders',''),/тренировку/);
    await book.close();book=new ReminderBook(url.href);await book.init();
    const sent:Record<string,unknown>[]=[];
    const opts={book,host,bot:owner.bot,groups:[owner.group],store:new MemoryStore(),
      api:{async call<T>(method:string,body?:Record<string,unknown>){assert.equal(method,'sendMessage');sent.push(body!);return {} as T;}}};
    worker=startReminderQueue(opts);await worker.tick();
    assert.equal(await queue.getDelayedCount(),2);
    assert.equal(sent.length,0);
    assert.match(await book.command(owner,'cancel',b.id),/Отменено/);
    assert.doesNotMatch(await book.command(owner,'confirm',b.id),/Запланировано/);
    for(let i=0;i<80&&sent.length===0;i++)await delay(100);
    await worker.close();worker=undefined;
    for(const task of [a,b])await deliverTicket(opts,{id:task.id,when:task.available_at.getTime()});
    assert.equal(sent.length,1);assert.equal(sent[0].chat_id,owner.group);assert.equal(sent[0].message_thread_id,9);
    assert.match(String(sent[0].text),/тренировку/);
    assert.equal((await book.pending(owner.bot,[owner.group])).length,0);
    const ambiguous=await book.draft(owner,15,{...draft,due:new Date(Date.now()+10000)});
    await book.command(owner,'confirm',ambiguous.id);
    await admin.query("UPDATE "+schema+".telegram_reminders SET available_at=date_trunc('milliseconds',now()) WHERE id=$1",[ambiguous.id]);
    const [ready]=await book.pending(owner.bot,[owner.group]);
    const failedTicket={id:ambiguous.id,when:ready.available_at.getTime()};
    let attempted=0;
    const uncertain={...opts,api:{async call<T>():Promise<T>{attempted++;throw new Error('Socket closed after sending');}}};
    await deliverTicket(uncertain,failedTicket);
    await deliverTicket(uncertain,failedTicket);
    assert.equal(attempted,1);
    assert.match(await book.command(owner,'reminders',''),/Доставка не подтверждена/);
    const digest=await book.draft(owner,14,{...draft,kind:'digest',due:new Date(Date.now()+10000)});
    await book.command(owner,'confirm',digest.id);
    await admin.query("UPDATE "+schema+".telegram_reminders SET available_at=date_trunc('milliseconds',now()) WHERE id=$1",[digest.id]);
    const [pending]=await book.pending(owner.bot,[owner.group]);
    const claimed=await book.claim(owner.bot,[owner.group],digest.id,pending.available_at);
    assert.ok(claimed);await book.finish(claimed,'sent');
    const repeat=await admin.query('SELECT due_at,status FROM '+schema+'.telegram_reminders WHERE id=$1',[digest.id]);
    assert.equal(repeat.rows[0].status,'scheduled');
    assert.equal(repeat.rows[0].due_at.getTime()-digest.due_at.getTime(),7*86400000);
  }finally{
    await worker?.close();await queue.obliterate({force:true});await queue.close();
    await book.close();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();
  }
});
