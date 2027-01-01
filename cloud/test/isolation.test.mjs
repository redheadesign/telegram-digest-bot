// All IDs, names and messages are synthetic test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';
import {cipher} from '../lib/base.mjs';
import {workerAction} from '../lib/queue.mjs';
import {handleUpdate} from '../lib/bot.mjs';
import {seedMessages} from './messages-fixture.mjs';

test('two chats, pause, out-of-order edit, consent invalidation and Telegram retry',async()=>{
 const pg=await PGlite.create();try{
 await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
 await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
 const db=fn=>pg.transaction(async tx=>fn(async(s,p=[]) =>(await tx.query(s,p)).rows));
 const c=cipher(Buffer.alloc(32,6).toString('base64')),owner='765';
 let t=1700000900,seq=100;
 const update=u=>db(q=>handleUpdate(q,u,{owner,c,t}));
 const publish=[];
 const run=(x,send=async(_,v)=>{publish.push(v);return {message_id:1};})=>workerAction(x,{db,c,t,owner,send});
 for(const gid of ['-100123','-100456']){
  await pg.query('INSERT INTO groups(id,title,member,selected,active,cursor_at,next_at) VALUES($1,$2,true,true,true,$3,$4)',[gid,c.seal('group:'+gid,gid),t-900,t]);
  await pg.query('INSERT INTO authors VALUES($1,$2,$3)',[gid,'8',t-900]);
  const m={chat:{id:Number(gid),type:'supergroup'},from:{id:8,first_name:'Аня'},date:t-60,message_id:10,text:'Тема '+gid};
  await update({update_id:seq++,message:m});await update({update_id:seq++,edited_message:{...m,text:'Новое '+gid,edit_date:t-3}});
  await update({update_id:seq++,edited_message:{...m,text:'Старое',edit_date:t-10}});
  await update({update_id:seq++,message:{...m,message_id:11,text:'Чужое',forward_origin:{type:'hidden_user'}}});
  await seedMessages(pg,c,gid,'8',t-59,50);
 }
 const request={op:'claim',profile:'v1',claim_key:'a'.repeat(32)};
 const claim=await run(request);assert.equal(claim.messages.length,51);const s=claim.messages[0].text;
 assert.equal((await run(request)).id,claim.id);
 assert.equal((await run(request)).lease,claim.lease);
 assert.match(s,/^Новое -100/);const gid=s.split(' ')[1];
 assert.equal((await update({update_id:seq++,callback_query:{from:{id:777},message:{chat:{id:777,type:'private'}},data:'stop:'+gid+':0'}})),undefined);
 const item={id:10,kind:'topic',quote:s,text:s};
 const lease={id:claim.id,lease:claim.lease};
 await run({...lease,op:'checkpoint',index:0,items:[item]});
 await run({...lease,op:'pause'});assert.equal((await run({...lease,op:'heartbeat'})).status,'stale');
 const resumed=await run({op:'claim',profile:'v1'});assert.equal(resumed.id,claim.id);assert.deepEqual(resumed.parts,[[item]]);
 const rate=await run({id:resumed.id,lease:resumed.lease,op:'finish',items:[item]},async()=>{throw Object.assign(Error(),{code:429,retry:20});});
 assert.equal(rate.status,'queued');
 const other=await run({op:'claim'});assert.notEqual(other.id,claim.id);assert.notEqual(other.messages[0].text,s);
 await assert.rejects(run({id:other.id,lease:other.lease,op:'finish',items:[item]}));
 t+=21;const retry=await run({op:'claim'});assert.equal(retry.id,claim.id);
 await run({id:retry.id,lease:retry.lease,op:'finish',items:[item]});assert.equal(publish[0].chat_id,gid);assert.equal(publish.length,1);
 assert.equal((await run({id:retry.id,lease:retry.lease,op:'finish',items:[item]})).status,'stale');
 assert.equal((await run({id:retry.id,op:'outcome'})).status,'sent');assert.equal(publish.length,1);
 const health=await run({op:'status'});
 const sent=health.groups.find(g=>g.last_scheduled_state==='sent'),running=health.groups.find(g=>g.last_scheduled_state==='running');
 assert.equal(Number(sent.buffered),0);assert.equal(Number(sent.retained_facts),0);assert.equal(Number(sent.pending),0);
 assert.equal(Number(running.buffered),51);assert.equal(Number(running.retained_facts),0);assert.equal(Number(running.pending),1);
 await pg.query('INSERT INTO published_facts VALUES($1,10,$2,$3,$4,$5)',[gid,'8',t-100,'old archive',t+500]);
 await pg.query('INSERT INTO messages VALUES($1,12,$2,$3,$3,200,$4,$5)',[gid,'8',t-100,'late source',t+500]);
 assert.deepEqual(await run({op:'prune_delivered'}),{status:'pruned',archived_points:1,delivered_messages:1});
 assert.deepEqual(await run({op:'prune_delivered'}),{status:'pruned',archived_points:0,delivered_messages:0});
 assert.equal((await pg.query('SELECT count(*)::int AS n FROM messages')).rows[0].n,51);
 const otherLease={id:other.id,lease:other.lease};
 assert.equal((await run({...otherLease,op:'defer',reason:'codex'})).status,'queued');
 const held=(await pg.query('SELECT lease_end FROM jobs WHERE id=$1',[other.id])).rows[0];
 assert.equal(Number(held.lease_end),t+600);
 assert.equal((await run({op:'status'})).defer_until,undefined);
 t+=599;
 assert.equal((await run({op:'claim',cloudOnly:true})).status,'idle');
 t+=1;
 assert.equal((await run({op:'claim',cloudOnly:true})).id,other.id);
 }finally{await pg.close();}
});
