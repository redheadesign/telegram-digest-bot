// All IDs, names and messages are synthetic test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {cipher,DAY,nextBoundary} from '../lib/base.mjs';
import {handleUpdate} from '../lib/bot.mjs';
import {materialize,workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';
const epoch=s=>Date.parse(s)/1000;
test('DST gap, repeated hour and exact Moscow cutoff',()=>{
 assert.equal(nextBoundary(epoch('2026-03-28T10:00Z'),'02:30','Europe/Berlin'),epoch('2026-03-29T01:00Z'));
 assert.equal(nextBoundary(epoch('2026-10-24T12:00Z'),'02:30','Europe/Berlin'),epoch('2026-10-25T00:30Z'));
 assert.equal(nextBoundary(epoch('2026-11-22T16:00Z'),'19:00','Europe/Moscow'),epoch('2026-11-23T16:00Z'));
});

test('missed scheduled windows produce one digest per group and safely extend interrupted work',async()=>{
 const pg=await PGlite.create();
 try{
  await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
  await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
  const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
  const c=cipher(Buffer.alloc(32,2).toString('base64')),first=epoch('2026-12-01T16:00Z');
  const groups=['-1000000000012','-1000000000013'];
  let t=first;
  const deliveries=[];
  const action=input=>workerAction(input,{db,c,t,owner:'123',send:async(_method,body)=>{
    deliveries.push(body.chat_id);return {message_id:123};
  }});
  for(const [i,gid] of groups.entries()){
    await pg.query('INSERT INTO groups(id,title,selected,active,member,cursor_at,next_at) VALUES($1,$2,true,true,true,$3,$4)',
      [gid,'Fixture',first-DAY,i===0?first:first+DAY]);
    await pg.query('INSERT INTO authors VALUES($1,$2,$3)',[gid,'8',first-DAY]);
    await seedMessages(pg,c,gid,'8',first-30,55);
    await seedMessages(pg,c,gid,'8',first+DAY-30,56,gid,2000);
    await seedMessages(pg,c,gid,'8',first+DAY+30,30,gid,3000);
  }
  const before=await action({op:'claim'});
  const old={id:before.id,lease:before.lease};
  assert.equal(before.messages.length,55);
  const fact={kind:'topic',id:1000,topic:'Тема',quote:'Фоновая реплика',text:'Обсудили тему'};
  assert.equal((await action({...old,op:'checkpoint',index:0,items:[fact]})).status,'ok');
  // A healthy lease protects the active issue, even when the next cutoff is due.
  await db(q=>q('UPDATE jobs SET lease_end=$1 WHERE id=$2',[first+DAY+180,old.id]));
  t=first+DAY;
  await db(q=>materialize(q,t,groups[0]));
  assert.equal(Number((await pg.query('SELECT b FROM jobs WHERE id=$1',[old.id])).rows[0].b),first);
  t+=181;
  for(const gid of groups){
    const merged=await action({op:'claim'});
    assert.equal(merged.status,'job');
    assert.equal(merged.messages.length,111);
    assert.deepEqual(merged.parts,[]);
    if(gid===groups[0]){
      assert.equal(merged.id,old.id);
      assert.equal((await action({...old,op:'heartbeat'})).status,'stale');
    }
    assert.equal((await action({id:merged.id,lease:merged.lease,op:'finish',items:[fact]})).status,'sent');
  }
  assert.deepEqual(deliveries.sort(),groups);
  assert.equal((await action({op:'claim'})).status,'idle');
  const windows=(await pg.query("SELECT a,b FROM jobs WHERE state='sent'")).rows;
  assert.equal(windows.length,2);
  for(const w of windows)assert.deepEqual([Number(w.a),Number(w.b)],[first-DAY,first+DAY]);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM messages')).rows[0].n,60);
 }finally{await pg.close();}
});

test('wait at 50, carry into the next scheduled window, and attach only matching artwork',async()=>{
 const pg=await PGlite.create();
 try{
  await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
  await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
  const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
  const c=cipher(Buffer.alloc(32,2).toString('base64')),gid='-1000000000012';
  let t=epoch('2026-11-27T16:00Z');
  await pg.query("INSERT INTO groups(id,title,selected,active,member,cursor_at,next_at,forum,dest_thread) VALUES($1,'unused',true,true,true,$2,$3,true,15)",[gid,t-DAY,t]);
  await pg.query("INSERT INTO authors VALUES($1,'8',$2)",[gid,t-DAY]);
  await seedMessages(pg,c,gid,'8',t-10,50);
  const uploads=[];
  const action=input=>workerAction(input,{db,c,t,owner:'123',send:async(m,body)=>{
   assert.equal(m,'sendRichMessage');
   uploads.push(body);
   return {message_id:18};
  }});
  assert.equal((await action({op:'claim'})).status,'idle');
  const afterSkip=(await pg.query('SELECT cursor_at,next_at FROM groups')).rows[0];
  assert.equal(Number(afterSkip.cursor_at),t-DAY);
  assert.equal(Number(afterSkip.next_at),t+DAY);
  assert.equal((await pg.query('SELECT id FROM jobs')).rows.length,0);
  await seedMessages(pg,c,gid,'8',t+30,1,gid,2000);
  t+=DAY;
  const job=await action({op:'claim'});
  assert.equal(job.illustrations,true);
  assert.equal(job.illustration_style,'gazette');
  assert.equal(job.meme_gallery,true);
  assert.equal(job.messages.length,51);
  const jpeg=Buffer.concat([Buffer.from([255,216]),Buffer.alloc(100),Buffer.from([255,217])]).toString('base64');
  assert.equal((await action({op:'finish',id:job.id,lease:job.lease,
   items:[{kind:'topic',id:1000,topic:'План',quote:'Фоновая реплика',text:'Обсудили план'}],
   illustrations:[{topic:'План',jpeg},{topic:'Несуществующая тема',jpeg}],
   memes:[{sourceId:1001,caption:'Кот <принимает> план',jpeg},{sourceId:1002,caption:'Кот & правки',jpeg},
         {sourceId:9000,caption:'Чужое сообщение',jpeg}]})).status,'sent');
  const form=uploads[0];
  assert(form instanceof FormData);
  assert.equal(form.get('chat_id'),gid);
  assert.equal(form.get('message_thread_id'),'15');
  assert.equal(form.get('illustration1').type,'image/jpeg');
  assert.equal(form.has('illustration2'),false);
  const content=JSON.parse(form.get('rich_message'));
  assert.match(content.html,/<h2>План<\/h2>\s*<img src="tg:\/\/photo\?id=illustration1"\/>/);
  assert(content.html.indexOf('<h2>План')<content.html.indexOf('<h2>Мемы дня'));
  assert(content.html.includes('<tg-slideshow><img src="tg://photo?id=meme1"/><img src="tg://photo?id=meme2"/><figcaption>' +
    '<a href="https://t.me/c/12/1001">Кот &lt;принимает&gt; план</a> · '+
    '<a href="https://t.me/c/12/1002">Кот &amp; правки</a></figcaption></tg-slideshow>'));
  assert(content.html.includes('Кот &amp; правки'));
  assert(!content.html.includes('Чужое сообщение'));
  assert.deepEqual(content.media.map(x=>x.media.media),['attach://illustration1','attach://meme1','attach://meme2']);
  assert(form.has('meme2'));
  assert.equal((await pg.query('SELECT mid FROM messages')).rows.length,0);
 }finally{await pg.close();}
});

test('a memes-only edition retains captions on a definitive media rejection and never publishes ungrounded slides',async()=>{
 const pg=await PGlite.create();
 try{
  await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
  await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
  const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
  const c=cipher(Buffer.alloc(32,2).toString('base64')),gid='-1000000000012';
  let t=epoch('2026-11-27T16:00Z');
  await pg.query("INSERT INTO groups(id,title,selected,active,member,cursor_at,next_at,illustration_style) VALUES($1,'unused',true,true,true,$2,$3,'red_ink')",[gid,t-DAY,t]);
  await pg.query("INSERT INTO authors VALUES($1,'8',$2)",[gid,t-DAY]);
  const sends=[];
  const action=input=>workerAction(input,{db,c,t,owner:'123',send:async(m,body)=>{
   sends.push(body);
   if(body instanceof FormData)throw Object.assign(Error('no media permission'),{code:403});
   return {message_id:11};
  }});
  await seedMessages(pg,c,gid,'8',t-10,51);
  const job=await action({op:'claim'});
  assert.equal(job.illustration_style,'red_ink');
  const jpeg=Buffer.concat([Buffer.from([255,216]),Buffer.alloc(100),Buffer.from([255,217])]).toString('base64');
  const finish={op:'finish',id:job.id,lease:job.lease,quiet:true,items:[],
   memes:[{sourceId:1000,caption:'Печать у кота',jpeg},{sourceId:1000,caption:'Дубль',jpeg},{sourceId:1001,caption:'Перерыв на рыбку'}]};
  assert.equal((await action(finish)).status,'sent');
  assert.equal(sends.length,2);
  const rich=JSON.parse(sends[0].get('rich_message')).html;
  assert(rich.startsWith('<h1>Мемы дня</h1>'));
  assert(rich.includes('<figure>'));assert(!rich.includes('<tg-slideshow>'));
  const plain=sends[1].rich_message.markdown;
  assert(plain.startsWith('# Мемы дня'));assert(plain.includes('Печать у кота'));assert(plain.includes('Перерыв на рыбку'));
  assert(!plain.includes('Дубль'));assert(!plain.includes('tg://'));assert(!plain.includes('Итоги переписки'));
  assert.equal((await action(finish)).status,'stale');
  await seedMessages(pg,c,gid,'8',t+30,51,gid,2000);t+=DAY;
  const second=await action({op:'claim'});
  assert.equal((await action({...finish,id:second.id,lease:second.lease})).status,'empty');
  assert.equal(sends.length,2);
 }finally{await pg.close();}
});
test('actual PostgreSQL workflow: ownership, membership, consent, timezone, checkpoints, publication, expiry',async()=>{
 const pg=await PGlite.create();try {
 await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
 await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
 const db=fn=>pg.transaction(async tx=>{await tx.query('SELECT id FROM digest_lock WHERE id=1 FOR UPDATE');return fn(async(s,p=[]) =>(await tx.query(s,p)).rows);});
 const c=cipher(Buffer.alloc(32,5).toString('base64'));const owner='123', gid='-100555';
 let t=epoch('2026-11-21T15:50Z'),seq=1;const published=[];
 const update=u=>db(q=>handleUpdate(q,{update_id:seq++,...u},{owner,c,t}));
 const msg=(text,more={})=>update({message:{chat:{id:123,type:'private'},from:{id:123},text,...more}});
 const press=data=>update({callback_query:{from:{id:123},message:{chat:{type:'private',id:123}},data}});
 const action=(op,send=async(m,x)=>{assert.equal(m,'sendRichMessage');published.push(x);return {message_id:15};})=>workerAction(op,{db,c,t,owner,send});
 const group=async()=> (await pg.query('SELECT * FROM groups WHERE id=$1',[gid])).rows[0];
 const button=async op=>press(op+':'+gid+':'+(await group()).generation);
 const post=(mid,text,ts,uid=456)=>({message:{from:{id:uid,first_name:'Ира'},chat:{id:Number(gid),type:'supergroup'},message_id:mid,date:ts,text}});
 const foreign=await update({my_chat_member:{from:{id:1},chat:{id:-50,type:'supergroup'},new_chat_member:{status:'member'}}});
 assert.deepEqual(foreign,{leaveGroup:'-50'});
 assert.equal((await pg.query('SELECT * FROM groups')).rows.length,0);
 let r=await press('add');
 await msg('',{chat_shared:{chat_id:Number(gid),title:'Тест',request_id:r.reply_markup.keyboard[0][0].request_chat.request_id}});
 assert.equal((await group()).active,false);assert.match((await button('start')).text,/добавьте бота/);
 await update({my_chat_member:{from:{id:123},chat:{id:Number(gid),title:'Тест',type:'supergroup'},new_chat_member:{status:'member'}}});
 await button('forget');await msg('789');await button('start');assert.equal((await group()).active,true);
 await update(post(1,'Шум другого автора',t,789));await update(post(2,'Ира проверит оплату.',t+1)); const cutoff=Number((await group()).next_at);
 t=cutoff;await update(post(3,'Следующий день',cutoff));await update(post(2,'Ира проверит оплату.',cutoff-599));
 assert.equal((await pg.query('SELECT * FROM messages')).rows.length,2);
 await seedMessages(pg,c,gid,'456',cutoff-1,50);
 const j=await action({op:'claim'});assert.equal(j.status,'job');assert.equal(j.messages[0].id,2);assert.equal(j.messages.length,51);assert.equal((await action({op:'claim'})).status,'idle');
 const item={kind:'action',id:2,quote:'проверит оплату',text:'Ира проверит оплату.'};
 const handle={id:j.id,lease:j.lease};
 assert.equal((await action({...handle,op:'checkpoint',index:0,items:[item]})).status,'ok');
 const resume=await action({...handle,op:'claim'});assert.deepEqual(resume.parts,[[item]]);assert.equal((await action({...handle,op:'finish',items:[item]})).status,'stale');
 await assert.rejects(action({id:j.id,lease:resume.lease,op:'finish',items:[{...item,id:3}]}));
 const finish={id:j.id,lease:resume.lease,op:'finish',items:[item]};
 assert.equal((await action(finish)).status,'sent');assert.equal((await action(finish)).status,'stale');assert.equal(published.length,1);assert.equal(published[0].chat_id,gid);
 assert.equal(published[0].rich_message.skip_entity_detection,true);
 assert.match(published[0].rich_message.markdown,/^# Итоги переписки/);
 assert(published[0].rich_message.markdown.includes('<p>Ира проверит оплату.</p>'));
 assert.doesNotMatch(published[0].rich_message.markdown,/№2|t\.me\/c\//);
 const health=await action({op:'status'});assert.equal(health.latest_manual,null);
 assert.equal(health.recent_scheduled[0].state,'sent');assert.equal(health.recent_scheduled[0].delivered,true);
 assert.equal(health.groups[0].active,true);assert.equal(Number(health.groups[0].pending),0);
 assert.equal((await pg.query('SELECT mid FROM messages')).rows[0].mid,3);
 await seedMessages(pg,c,gid,'456',t+1,50);
 t+=86400; const j2=await action({op:'claim'});assert.equal(j2.messages[0].id,3);
 await button('forget');await msg('456');assert.equal((await action({op:'heartbeat',id:j2.id,lease:j2.lease})).status,'stale');
 await press('restore:'+gid+':'+(await group()).generation+':456');await update(post(5,'Отменили перенос',t));
 await seedMessages(pg,c,gid,'456',t+1,50);
 t+=86400;const j3=await action({op:'claim'});assert.equal(j3.status,'job');
 const result=await action({id:j3.id,lease:j3.lease,op:'finish',items:[{kind:'decision',id:5,quote:'Отменили перенос',text:'Отменили перенос'}]},async()=>{throw Error('lost acknowledgement')});
 assert.equal(result.status,'queued');
 assert.equal((await action({op:'claim'})).status,'idle');
 t+=600;
 const replay=await action({op:'claim'});
 assert.equal(replay.id,j3.id);
 const lost=await action({id:replay.id,lease:replay.lease,op:'finish',items:[{kind:'decision',id:5,quote:'Отменили перенос',text:'Отменили перенос'}]},async()=>{throw Error('lost acknowledgement')});
 assert.equal(lost.status,'unknown');assert.equal((await action({op:'claim'})).status,'idle');
 const prompt=await button('retry'), confirm=prompt.reply_markup.inline_keyboard[0][0].callback_data;
 assert.match(confirm,/^confirmretry:/);
 assert.match((await press(confirm)).text,/снова в очереди/);
 await press(confirm);
 const again=await action({op:'claim'});
 assert.equal(again.id,j3.id);
 assert.equal((await action({id:again.id,lease:again.lease,op:'finish',items:[{kind:'decision',id:5,quote:'Отменили перенос',text:'Отменили перенос'}]})).status,'sent');
 await update(post(6,'Старое сообщение',t));t+=10*86400;assert.equal((await action({op:'claim'})).status,'idle');
 assert.match((await press('stats')).text,/Docker/);assert.match((await press('list')).text,/Мои группы/);
 }finally{await pg.close();}
});
