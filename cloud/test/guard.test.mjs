// All IDs, names and messages are synthetic test fixtures.
import test,{after,before,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {cipher,DAY} from '../lib/base.mjs';
import {handleUpdate} from '../lib/bot.mjs';
import {backoff,MAX_ATTEMPTS} from '../lib/guard.mjs';
import {workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';

const owner='11',gid='-1000000000210',clock=Date.parse('2026-12-01T16:00Z')/1000;
const c=cipher(Buffer.alloc(32,8).toString('base64'));
const facts=[{kind:'topic',id:1000,topic:'Тест',quote:'Фоновая реплика',text:'Итоги встречи'}];
const privateChat={id:11,type:'private'};
let pg,t,seq,alerts,delivered;
const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
const query=(s,p=[])=>db(q=>q(s,p));
const send=async(method,body)=>{
  if(method==='sendMessage')alerts.push(body);
  else delivered.push(body);
  return {message_id:99};
};
const work=(input,overrides={})=>workerAction(input,{db,c,t,owner,send,...overrides});
const claim=(extra={})=>work({op:'claim',profile:'current',cloudOnly:true,...extra});
const act=({id,lease},op,extra={},overrides)=>work({id,lease,op,...extra},overrides);
const push=(u,update_id=seq++)=>db(q=>handleUpdate(q,{update_id,...u},{owner,c,t}));
const start=()=>push({message:{chat:privateChat,from:{id:11},text:'/start'}});
const click=(data,who=11,chat=privateChat,id)=>push({callback_query:{data,message:{chat},from:{id:who}}},id);
const buttons=reply=>reply.reply_markup.inline_keyboard.flat();
const button=(reply,match)=>buttons(reply).find(b=>match.test(b.text)).callback_data;
const jobState=async job=>(await query('SELECT state,note,lease_end FROM jobs WHERE id=$1',[job.id]))[0];
const seed=async id=>{
  await query('INSERT INTO groups(id,title,active,selected,member,cursor_at,next_at,history_from) VALUES($1,$2,true,true,true,$3,$4,$3)',
    [id,c.seal('group:'+id,'Скрытое название'),t-DAY,t]);
  await query('INSERT INTO authors VALUES($1,$2,$3)',[id,'8',t-DAY]);
  await seedMessages(pg,c,id,'8',t-30,51);
};
before(async()=>{
  pg=await PGlite.create();
  await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
  await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
});
beforeEach(async()=>{
  await pg.exec('TRUNCATE groups,dialog,receipts CASCADE');
  t=clock;seq=1;alerts=[];delivered=[];
  await seed(gid);
});
after(async()=>pg.close());

test('only private owner can snooze all jobs, preserve messages and cancel active leases',async()=>{
  const later=button(await start(),/Отложить на 1 день/);
  const oldCard=await click('show:'+gid+':0');
  assert.equal(button(oldCard,/Отложить все/),later);
  assert.equal(await click(later,44),undefined);
  assert.equal(await click(later,11,{id:Number(gid),type:'supergroup'}),undefined);
  const job=await claim();
  await act(job,'checkpoint',{items:facts,index:0});
  const paused=await click(later,11,privateChat,9800);
  assert.match(paused.text,/Сбор сообщений продолжается/);
  assert.equal(await click(later,11,privateChat,9800),undefined);
  for(const op of ['heartbeat','image','page','defer','finish','checkpoint']){
    assert.equal((await act(job,op,{items:facts})).status,'stale');
  }
  assert.equal((await jobState(job)).state,'queued');
  const run=button(await click('ondemand:'+gid+':0'),/7 дней/);
  assert.match((await click(run)).text,/отложены/);
  const next=await claim({id:job.id,lease:job.lease,hasMemory:true});
  assert.deepEqual(next,{status:'idle',defer_reason:'manual',defer_until:t+DAY});
  assert.equal((await work({op:'status'})).defer_until,t+DAY);
  assert.equal((await query('SELECT count(*)::int AS n FROM messages'))[0].n,51);
  t+=60;
  const newer=await click(later);
  assert.match((await click(button(paused,/Возобновить/))).text,/устарела/);
  assert.equal((await claim()).status,'idle');
  await click(button(newer,/Возобновить/));
  const manual=await claim();
  assert.equal(manual.status,'job');
  assert.notEqual(manual.id,job.id);
  assert.equal((await act(manual,'finish',{items:facts})).status,'sent');
  assert.equal((await claim()).status,'idle');
  assert.equal(alerts.length,0);
  assert.equal(delivered.length,1);
});

test('quota is probed automatically while other model failures stay local to the job',async()=>{
  await seed('-1000000000211');
  const job=await claim();
  const first=await act(job,'defer',{reason:'quota',detail:'PRIVATE_EXCEPTION_TEXT'});
  assert.equal(first.status,'queued');
  assert.equal(first.defer_until,clock+3600);
  assert.equal(alerts.length,1);
  assert.equal(alerts[0].chat_id,owner);
  assert.match(alerts[0].text,/лимит модели/);
  assert.doesNotMatch(JSON.stringify(alerts),/PRIVATE_EXCEPTION_TEXT|Скрытое название|Фоновая реплика|Участник/);
  t+=3599;
  assert.equal((await claim({profile:'new',hasMemory:true})).status,'idle');
  t++;
  const next=await claim();
  assert.equal(next.id,job.id);
  assert.deepEqual(await act(next,'defer',{reason:'codex',detail:'connection'}),{status:'queued'});
  const other=await claim();
  assert.notEqual(other.id,job.id);
  assert.equal((await act(other,'finish',{items:facts})).status,'sent');
  t+=1199;assert.equal((await claim()).status,'idle');t++;
  const third=await claim();
  assert.equal(third.id,job.id);
  assert.equal((await act(third,'finish',{items:facts})).status,'sent');
  assert.equal(alerts.length,1);
  assert.equal(delivered.length,2);
});

test('expired sending lease gets one delayed recovery, confirmed and old unknown jobs stay closed',async()=>{
  const job=await claim();
  await query("UPDATE jobs SET state='sending',lease_end=$1 WHERE id=$2",[t-1,job.id]);
  assert.equal((await claim()).status,'idle');
  assert.equal((await jobState(job)).state,'queued');
  t+=600;
  const again=await claim();
  assert.equal(again.id,job.id);
  assert.equal((await act(again,'finish',{items:facts})).status,'sent');
  assert.equal(delivered.length,1);
  await query("INSERT INTO jobs(id,gid,a,b,state,expires) VALUES('yesterday',$1,$2,$3,'unknown',$4)",[gid,t-2*DAY,t-DAY,t+DAY]);
  t+=1200;
  assert.equal((await claim()).status,'idle');
  assert.equal((await jobState({id:'yesterday'})).state,'unknown');
  assert.equal(delivered.length,1);
});

test('transport retry survives restart and cannot replay a confirmed post',async()=>{
  const job=await claim();
  const lost=async()=>{throw new TypeError('fetch failed')};
  const events=[];
  assert.equal((await act(job,'finish',{items:facts},{send:lost,log:x=>events.push(x)})).status,'queued');
  assert.deepEqual(events,['delivery_transport','delivery_auto_retry']);
  assert.equal((await work({op:'outcome',id:job.id})).snapshot,job.snapshot);
  assert.equal((await act(job,'finish',{items:facts})).status,'stale');
  t+=599;
  assert.equal((await claim()).status,'idle');
  assert.match((await click('stats')).text,/автоповтор с/);
  t++;
  const next=await claim();
  assert.equal(next.id,job.id);
  assert.equal((await act(next,'finish',{items:facts})).status,'sent');
  assert.equal((await act(next,'finish',{items:facts})).status,'stale');
  t+=1200;
  assert.equal((await claim()).status,'idle');
  assert.equal(delivered.length,1);
  assert.equal(alerts.length,0);
  assert.equal((await work({op:'outcome',id:job.id})).snapshot,null);
});

test('DNS and explicit Telegram failures retry separately from lost acknowledgements',async()=>{
  let original;
  for(const [i,error] of [{cause:{code:'EAI_AGAIN'}},{code:502},{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}}].entries()){
    const job=await claim();
    original??=job.id;
    assert.equal(job.id,original);
    const events=[];
    const result=await act(job,'finish',{items:facts},{send:async()=>{throw error;},log:x=>events.push(x)});
    assert.equal(result.status,'queued');
    assert.deepEqual(events,[i===1?'delivery_upstream_5xx':'delivery_connect','delivery_auto_retry']);
    t+=backoff(i+1);
  }
  const last=await claim();
  assert.equal(last.id,original);
  assert.equal((await act(last,'finish',{items:facts})).status,'sent');
  assert.equal(alerts.length,0);
});

test('backoff and hard limit survive restarts, duplicate claims and notification timeout',async()=>{
  const req={claim_key:'a'.repeat(32)};
  const job=await claim(req);
  for(let i=0;i<5;i++)assert.equal((await claim(req)).lease,job.lease);
  assert.equal((await act(job,'defer',{reason:'engine_error'})).status,'queued');
  t+=599;
  assert.equal((await claim()).status,'idle');
  t++;
  const second=await claim();
  assert.equal(second.id,job.id);
  assert.equal((await act(second,'defer',{reason:'service'})).status,'queued');
  t+=1199;
  assert.equal((await claim()).status,'idle');
  t++;
  for(let n=3;n<MAX_ATTEMPTS;n++){
    const current=await claim();
    assert.equal(current.id,job.id);
    assert.equal((await act(current,'defer',{reason:'service'})).status,'queued');
    t+=backoff(n);
  }
  const last=await claim();
  assert.equal(last.id,job.id);
  let sent=0;
  const failure=await act(last,'defer',{reason:'inference_timeout'},{send:async()=>{sent++;throw Error('timeout');}});
  assert.equal(failure.status,'failed');
  assert.equal(sent,1);
  assert.equal((await claim()).status,'idle');
  assert.equal((await act(last,'defer',{reason:'service'})).status,'stale');
  assert.equal((await jobState(last)).state,'failed');
  assert.equal(alerts.length,0);
});

test('lost worker leases and repeated Telegram 429 are finite',async()=>{
  let job;
  for(let i=0;i<MAX_ATTEMPTS;i++){
    job=await claim();assert.equal(job.status,'job');
    t+=181;
  }
  for(let i=0;i<4;i++)assert.equal((await claim()).status,'idle');
  assert.equal((await jobState(job)).state,'failed');
  assert.equal(alerts.length,1);
  const confirm=button(await click('retry:'+gid+':0'),/Проверил/);
  await click(confirm);
  for(let i=0;i<MAX_ATTEMPTS;i++){
    job=await claim();assert.equal(job.status,'job');
    const outcome=await act(job,'finish',{items:facts},{send:async(method,body)=>{
      if(method==='sendRichMessage')throw Object.assign(Error('limited'),{code:429,retry:120});
      return send(method,body);
    }});
    assert.equal(outcome.status,i<MAX_ATTEMPTS-1?'queued':'failed');
    t+=119;
    assert.equal((await claim()).status,'idle');
    t++;
  }
  assert.equal(alerts.length,2);
  assert.match(alerts[1].text,/Telegram ограничил/);
  assert.equal(delivered.length,0);
});

test('owner pause is respected and a second ambiguous delivery cannot start a retry loop',async()=>{
  const job=await claim();
  let gap=true;
  const interrupt=async fn=>{
    const result=await db(fn);
    if(gap){
      gap=false;
      await click('digest_later');
    }
    return result;
  };
  assert.equal((await act(job,'finish',{items:facts},{db:interrupt})).status,'stale');
  assert.equal(delivered.length,0);assert.equal(alerts.length,0);
  t+=DAY;
  const retry=await claim();
  const fail=async(method,body)=>{
    if(method==='sendMessage')return send(method,body);
    delivered.push(body);throw Error('PRIVATE_RAW_MESSAGE');
  };
  const events=[];
  assert.equal((await act(retry,'finish',{items:facts},{send:fail,log:x=>events.push(x)})).status,'queued');
  assert.deepEqual(events,['delivery_unconfirmed','delivery_auto_retry']);
  t+=600;
  const again=await claim();
  assert.equal(again.id,retry.id);
  assert.equal((await act(again,'finish',{items:facts},{send:fail})).status,'unknown');
  assert.equal((await act(retry,'finish',{items:facts},{send:fail})).status,'stale');
  t+=600;
  assert.equal((await claim()).status,'idle');
  assert.equal(alerts.length,1);assert.equal(alerts[0].chat_id,owner);
  assert.doesNotMatch(alerts[0].text,/PRIVATE_RAW_MESSAGE/);
  assert.equal(delivered.length,2);
});

test('deselection prevents cache reuse and delivery even when a lease was valid',async()=>{
  const job=await claim();
  assert.equal(typeof job.group_generation,'number');
  assert.equal((await work({op:'outcome',id:job.id})).snapshot,job.snapshot);
  await query('UPDATE groups SET selected=false WHERE id=$1',[gid]);
  assert.equal((await work({op:'outcome',id:job.id})).snapshot,null);
  assert.equal((await act(job,'finish',{items:facts})).status,'stale');
  t+=181;
  assert.equal((await claim()).status,'idle');
  assert.equal(delivered.length,0);
});

test('a proxy error without a Telegram response gets only one replay',async()=>{
  const unavailable=async(method,body)=>{
    if(method==='sendMessage')return send(method,body);
    throw Object.assign(Error('upstream'),{httpStatus:502});
  };
  const job=await claim();
  assert.equal((await act(job,'finish',{items:facts},{send:unavailable})).status,'queued');
  t+=600;
  assert.equal((await act(await claim(),'finish',{items:facts},{send:unavailable})).status,'unknown');
  t+=7200;
  assert.equal((await claim()).status,'idle');
  assert.equal(alerts.length,1);
});
