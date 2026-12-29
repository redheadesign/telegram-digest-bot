// All IDs, names and messages are synthetic test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {cipher,DAY} from '../lib/base.mjs';
import {handleUpdate} from '../lib/bot.mjs';
import {workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';

test('automatic first post, durable exclusions, restart and audience boundaries',async()=>{
  const pg=await PGlite.create();
  try{
    await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
    await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
    const c=cipher(Buffer.alloc(32,7).toString('base64')),owner='11',gid='-100123',other='-100222';
    let t=1700000000,seq=1;
    const run=(sql,params=[])=>pg.query(sql,params).then(r=>r.rows);
    const update=u=>pg.transaction(tx=>handleUpdate(async(s,p=[])=>(await tx.query(s,p)).rows,{update_id:seq++,...u},{owner,c,t}));
    const group=async()=> (await run('SELECT * FROM groups WHERE id=$1',[gid]))[0];
    const button=async(op,arg)=>update({callback_query:{from:{id:11},message:{chat:{type:'private',id:11}},data:[op,gid,(await group()).generation,...(arg?[arg]:[])].join(':')}});
    const post=(id,uid,opts={},chat=gid)=>update({message:{chat:{id:Number(chat),type:'supergroup'},date:t,message_id:id,from:{id:Number(uid),first_name:'Друг'},text:'Сообщение '+id,...opts}});
    for(const id of [gid,other])await run('INSERT INTO groups(id,title,selected,member,active,history_from) VALUES($1,$2,true,true,false,$3)',[id,c.seal('group:'+id,'Группа'),t]);
    await run('UPDATE groups SET active=true WHERE id=$1',[other]);
    const started=await button('start');
    assert.doesNotMatch(JSON.stringify(started),/автоподхват|Разрешённых авторов|Вижу участников/i);
    await post(1,22);await post(2,23,{text:undefined,caption:'Подпись'});
    await post(3,24,{date:t-10});await post(4,25,{text:'/command'});
    await post(5,26,{from:{id:26,is_bot:true}});await post(6,27,{forward_origin:{type:'user'}});
    await post(7,22,{},other);
    assert.deepEqual((await run('SELECT mid FROM messages ORDER BY mid')).map(r=>r.mid),[1,2,7]);
    assert.equal((await run('SELECT * FROM authors')).length,3);
    const styles=await button('styles');
    const red=styles.reply_markup.inline_keyboard.flat().find(x=>x.callback_data.endsWith(':red_ink')).callback_data;
    await update({callback_query:{from:{id:22},message:{chat:{type:'private',id:22}},data:red}});
    assert.equal((await group()).illustration_style,'gazette');
    await button('style','unknown');
    assert.equal((await group()).illustration_style,'gazette');
    const card=await button('style','red_ink');
    assert.match(JSON.stringify(card),/Вампиры замки/);
    assert.equal((await group()).illustration_style,'red_ink');
    assert.equal((await run('SELECT illustration_style FROM groups WHERE id=$1',[other]))[0].illustration_style,'gazette');
    assert.equal((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).length,2);
    await run('INSERT INTO published_facts(gid,mid,uid,ts,body,expires) VALUES($1,100,$2,$3,$4,$5)',[gid,'22',t,'test',t+DAY]);
    await button('revoke','22');
    assert.deepEqual((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).map(r=>r.mid),[2]);
    assert.equal((await run('SELECT * FROM published_facts')).length,0);
    await post(8,22);await button('stop');await button('start');t+=8*DAY;
    await run('DELETE FROM participants WHERE seen_at<$1',[t-7*DAY]);
    await post(9,22);await post(10,33);
    assert.deepEqual((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).map(r=>r.mid),[10]);
    assert.match(JSON.stringify(await button('allow')),/⊘ ID 22/);
    await button('restore','22');await post(11,22);
    assert.deepEqual((await run('SELECT mid FROM messages WHERE gid=$1 ORDER BY mid',[gid])).map(r=>r.mid),[10,11]);
    await button('revoke','22');
    const old=await group();const prompt=await button('dest');
    const change=prompt.reply_markup.inline_keyboard.flat().find(x=>x.text==='Мне лично');
    assert.equal(change.callback_data,'deliver:'+gid+':'+old.generation+':owner');
    await button('resetdest','owner'); // Obsolete buttons must never reset the group.
    assert.equal((await group()).dest,'group');assert.equal((await group()).generation,old.generation);
    assert.equal((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).length,1);
    await button('show');await button('deliver','group');
    assert.equal((await group()).generation,old.generation);
    t+=60;await button('deliver','owner');
    const changed=await group();assert.equal(changed.dest,'owner');assert.equal(changed.active,true);
    assert.equal(Number(changed.history_from),t);
    assert.equal(changed.clock,old.clock);assert.equal(changed.zone,old.zone);
    assert((await run('SELECT uid FROM authors WHERE gid=$1',[gid])).some(x=>x.uid==='33'));
    assert.equal((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).length,0);
    await post(12,33,{date:t-1});await post(13,22);await post(14,34);
    assert.deepEqual((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).map(r=>r.mid),[14]);
    await button('stop');await button('deliver','group');await post(15,35);
    assert.equal((await run('SELECT mid FROM messages WHERE gid=$1',[gid])).length,0);
    assert.deepEqual((await run('SELECT mid FROM messages WHERE gid=$1',[other])).map(r=>r.mid),[7]);
    assert.equal((await run('SELECT uid FROM author_exclusions'))[0].uid,'22');
    assert.equal((await group()).active,false);
  }finally{await pg.close();}
});

test('photo without caption and reply are scoped to their active snapshot and author',async()=>{
  const pg=await PGlite.create();
  try{
    await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
    await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
    const c=cipher(Buffer.alloc(32,8).toString('base64')),gid='-1000000000777',t=1700000000,owner='11';
    const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
    await pg.query('INSERT INTO groups(id,title,selected,member,active,cursor_at,next_at) VALUES($1,$2,true,true,true,$3,$4)',[gid,c.seal('group:'+gid,'Тест'),t-100,t+10]);
    const chat={id:Number(gid),type:'supergroup'};
    const post=(id,uid,other)=>db(q=>handleUpdate(q,{update_id:id,message:{message_id:id,date:t,chat,from:{id:uid,first_name:'Саша'},...other}},{owner,t,c}));
    await post(3,21,{photo:[{file_id:'opaque',width:800,height:600}]});
    await post(4,22,{text:'После обеда',reply_to_message:{chat,message_id:3}});
    await post(5,22,{text:'Другая тема',external_reply:{chat,message_id:3}});
    await post(6,22,{sticker:{file_id:'static',width:512,height:512,emoji:'🐈',thumbnail:{file_id:'tiny',width:100,height:100}}});
    await seedMessages(pg,c,gid,'22',t+1,47);
    const work=input=>workerAction(input,{db,c,t:t+10,owner,send:async()=>({message_id:44}),fetchImage:async file=>({status:'image',match:['opaque','static'].includes(file)})});
    const job=await work({op:'claim'}),h={id:job.id,lease:job.lease};
    assert.equal(job.messages[0].media,'photo');assert.equal(job.messages[0].text,'');
    assert(!JSON.stringify(job).includes('opaque'));assert.equal(job.messages[1].reply,3);
    assert.notEqual(job.messages[0].actor,job.messages[1].actor);assert.equal(job.messages[2].reply,undefined);
    assert.deepEqual(await work({...h,op:'image',mid:3,version:3}),{status:'image',match:true});
    assert.equal(job.messages[3].emoji,'🐈');assert.equal(job.messages[3].media,'sticker');
    assert.deepEqual(await work({...h,op:'image',mid:6,version:6}),{status:'image',match:true});
    for(const op of [{...h,mid:3,version:4},{...h,mid:99,version:3},{...h,lease:'bad',mid:3,version:3}])
      assert.equal((await work({...op,op:'image'})).status,'stale');
    assert.equal((await work({...h,op:'finish',items:[{id:4,kind:'topic',topic:'Встреча',text:'Предложили встретиться после обеда',quote:'После обеда'}]})).status,'sent');
    assert.equal((await pg.query('SELECT mid FROM published_facts')).rows.length,0);
    await post(7,23,{photo:[{file_id:'late',width:640,height:480}]});
    assert.equal((await pg.query('SELECT mid FROM messages')).rows.length,0);
    assert.equal((await work({...h,op:'image',mid:3,version:3})).status,'stale');
    await db(q=>handleUpdate(q,{update_id:99,callback_query:{from:{id:11},message:{chat:{type:'private',id:11}},data:'revoke:'+gid+':0:21'}},{owner,t:t+12,c}));
    assert.equal((await pg.query('SELECT mid FROM published_facts')).rows.length,0);
  }finally{await pg.close();}
});
