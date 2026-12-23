import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.js';
import {summaryCases,prepareCase,scoreSummary} from '../src/summary-evaluation.js';
import {summaryContext,verifyDecisions,generateSummary,formatSummary,reconcileDecisions,type Decision,type SummaryScope} from '../src/summary.js';

const scope:SummaryScope={chat:'123',telegramChatId:'-100123',threadId:'7',before:100,botAuthorId:'user9',topic:''};
const row=(messageId:string,content:string,meta:Record<string,string>={})=>({id:messageId,title:'t',content,
  metadata:{chat:'123',telegramChatId:'-100123',threadId:'7',messageId,author:'Анна',date:'2026-01-02',...meta}});
const messages=summaryContext([row('1','Я принесу чай в 17:00.'),row('2','Спасибо!')],scope);
const decision:Decision={status:'active',owner:'Анна',deadline:'17:00',evidence:[{messageId:'1',quote:'Я принесу чай в 17:00.'}]};

test('summary selects recent unique messages in numeric order only from this group and topic',()=>{
  const rows=[row('10','да'),row('3','нет'),row('3','дубль'),row('12','/ask привет'),row('13','бот',{authorId:'user9'}),
    row('14','другой чат',{chat:'345'}),row('15','другая группа',{telegramChatId:'-123'}),
    row('16','другая тема',{threadId:'1'}),row('17','пересылка',{forwardedFrom:'Лев'}),row('100','команда'),row('101','позже')];
  assert.deepEqual(summaryContext(rows,scope).map(m=>m.messageId),['3','10']);
  assert.equal(summaryContext(Array.from({length:80},(_,i)=>row(String(i+1),'да')),scope).length,60);
  assert.equal(summaryContext(Array.from({length:80},(_,i)=>row(String(i+1),'я'.repeat(1600))),scope).length,10);
});
test('summary rejects invented evidence, owners, times, duplicate points and invalid schema',()=>{
  for(const bad of [{owner:'Иван'},{owner:'Ан'},{deadline:'7:00'},{deadline:'завтра'},
    {evidence:[]},{evidence:[{messageId:'77',quote:'Спасибо!'}]},
    {evidence:[{messageId:'1',quote:'Я принесу кофе в 17:00.'}]},{text:'плохая ссылка'}]){
    assert.throws(()=>verifyDecisions({decisions:[{...decision,...bad}]},messages),/MODEL_UNVERIFIED_SUMMARY/);
  }
  assert.throws(()=>verifyDecisions({decisions:[decision,decision]},messages),/MODEL_UNVERIFIED_SUMMARY/);
  const items=verifyDecisions({decisions:[decision]},messages);
  assert.match(formatSummary(items,messages,'-100123'),/https:\/\/t.me\/c\/123\/1\b/);
  assert.match(formatSummary(items,messages,'-123'),/#1\n«Я принесу чай/);
  assert.match(formatSummary([],messages,'-123'),/не нашёл/);
});
test('no messages means no provider call',async()=>{
  const store=new MemoryStore(),response=await generateSummary(store,scope);
  assert.equal((await store.usage()).calls,0);
  assert.match(response.answer,/нет доступных/);
});
test('all 50 references resolve to the original messages and scorer penalizes mistakes',async()=>{
  const cases=await summaryCases();
  assert.equal(new Set(cases.map(c=>c.id)).size,50);
  for(const c of cases){
    const {reference}=await prepareCase(c);
    assert.ok(scoreSummary(c,reference).passed);
    assert.equal(scoreSummary(c,[...reference,decision]).passed,false);
    if(reference.length){
      assert.equal(scoreSummary(c,[]).passed,false);
      for(const field of ['owner','deadline']){
        assert.equal(scoreSummary(c,[{...reference[0],[field]:'ошибка'},...reference.slice(1)]).passed,false);
      }
    }
  }
});

test('summary reconciles a cited plan through a later correction and cancellation',()=>{
  const initial=row('1','Встречаемся в студии 2026-01-03 в 18:00.');
  const correction=row('2','Поправка. Встреча в студии переносится на 20:00.');
  const cancel=row('3','Встречу в студии отменили.');
  const context=summaryContext([initial,correction],scope);
  const old:Decision={status:'active',evidence:[{messageId:'1',quote:initial.content}],owner:null,deadline:'18:00'};
  const ref=verifyDecisions({decisions:[old]},context);
  const [current]=reconcileDecisions(ref,context);
  assert.equal(current.status,'active');
  assert.equal(current.deadline,'20:00');
  assert.deepEqual(current.evidence.map(e=>e.messageId),['2']);
  const withCancel=summaryContext([initial,correction,cancel],scope);
  const [closed]=reconcileDecisions(ref,withCancel);
  assert.equal(closed.status,'cancelled');
  assert.deepEqual(closed.evidence.map(e=>e.messageId),['3']);
  assert.match(formatSummary([closed],withCancel,'-100123'),/Отменено[\s\S]+отменили/);
});

test('summary exposes both conflicting sources and ignores a separate cancellation',()=>{
  const first=row('1','Встречаемся в студии 2026-01-03 в 18:00.');
  const later=row('2','Встречаемся в студии 2026-01-03 в 20:00.');
  const other=row('3','Тренировку в бассейне отменили.');
  const context=summaryContext([first,later,other],scope);
  const old:Decision={status:'active',evidence:[{messageId:'1',quote:first.content}],owner:null,deadline:'18:00'};
  const [unclear]=reconcileDecisions([old],context);
  assert.equal(unclear.status,'unclear');
  assert.deepEqual(unclear.evidence.map(e=>e.messageId),['1','2']);
  assert.doesNotMatch(formatSummary([unclear],context,'-123'),/Когда —/);
  assert.deepEqual(reconcileDecisions([old],summaryContext([first,other],scope)),[old]);
});

test('summary distinguishes an explicit replacement from its cancellation in the same message',()=>{
  const combined=row('2','Первую площадку отменили. Решили ехать на вторую площадку.');
  const context=summaryContext([row('1','Утвердили первую площадку.'),combined],scope);
  const items=reconcileDecisions([{status:'cancelled',evidence:[{messageId:'2',quote:combined.content}],
    owner:null,deadline:null}],context);
  assert.deepEqual(items.map(item=>[item.status,item.evidence[0].quote]),[
    ['cancelled','Первую площадку отменили.'],['active','Решили ехать на вторую площадку.']
  ]);
});

test('older conflicting sources matter even if the answer only cites the newest one',()=>{
  const first=row('1','Репетиция по плану в 18:00.');
  const later=row('2','Репетиция по плану в 20:00.');
  const context=summaryContext([first,later],scope);
  const [item]=reconcileDecisions([{status:'active',evidence:[{messageId:'2',quote:later.content}],
    owner:null,deadline:'20:00'}],context);
  assert.equal(item.status,'unclear');
});

test('summary keeps the replacement owner and normalizes a deadline without its preposition',()=>{
  const retired=row('4','Колонку привезти не смогу.');
  const current=row('5','Колонку к четвергу привезу я.',{author:'Вадим',replyTo:'4'});
  const context=summaryContext([retired,current],scope);
  const items=reconcileDecisions([{status:'active',evidence:[{messageId:'4',quote:retired.content},
    {messageId:'5',quote:current.content}],owner:'Вадим',deadline:'к четвергу'}],context);
  assert.deepEqual(items,[{status:'active',evidence:[{messageId:'5',quote:current.content}],owner:'Вадим',deadline:'четвергу'}]);
});
