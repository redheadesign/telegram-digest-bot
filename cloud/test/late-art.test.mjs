import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {cipher,DAY} from '../lib/base.mjs';
import {workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';

// Synthetic messages, a synthetic JPEG envelope and no external network calls.
const owner='11',gid='-101',uid='33';
const scene={slot:'art:0',style:'gazette',scene:'A juggler balances two blue clocks.'};
const meme={slot:'meme:0',style:'gazette',scene:'A cartoon goose.'};
const items=[{id:1000,kind:'topic',topic:'Часы',text:'Обсудили время.',quote:'Фоновая реплика'}];
const jpeg=Buffer.from([255,216,...new Array(80).fill(7),255,217]).toString('base64');
const handle=({id,lease},op,extra={})=>({id,lease,op,...extra});

test('deferred illustrations are independent from acknowledged digests',async suite=>{
  const pg=await PGlite.create();
  suite.after(()=>pg.close());
  for(const name of ['ILLUSTRATIONS','MEMES']){
    const saved=process.env[name];
    suite.after(()=>{if(saved===undefined)delete process.env[name];else process.env[name]=saved;});
  }
  const ddl=async file=>pg.exec(await readFile(new URL('../'+file,import.meta.url),'utf8'));
  await ddl('schema.sql');
  await ddl('late-art.sql');
  const c=cipher(Buffer.alloc(32,3).toString('base64'));
  const query=(sql,args=[])=>pg.query(sql,args).then(result=>result.rows);
  const db=fn=>pg.transaction(tx=>fn((sql,args=[])=>tx.query(sql,args).then(result=>result.rows)));
  const calls=[];
  const send=async(method,body)=>{
    calls.push({method,body});
    return {message_id:method==='sendRichMessage'?147:148};
  };
  let t=1700000000;
  const run=(input,overrides={})=>workerAction(input,{db,c,t,owner,send,...overrides});
  const claim=(options={},overrides)=>run({op:'claim',...options},overrides);
  const post=(job,extra={},overrides)=>run(handle(job,'finish',{items,pending_art:[scene],...extra}),overrides);
  const draw=(job,overrides)=>run(handle(job,'art_finish',{jpeg}),overrides);
  const artRows=()=>query('SELECT * FROM late_art ORDER BY slot');
  const create=async(id='issue')=>{
    await seedMessages(pg,c,gid,uid,t-10,51);
    await query('INSERT INTO jobs(id,gid,a,b,expires,manual) VALUES($1,$2,$3,$4,$5,true)',
      [id,gid,t-60,t,t+7*DAY]);
    const job=await claim();
    assert.equal(job.status,'job');
    return job;
  };
  suite.beforeEach(async()=>{
    process.env.ILLUSTRATIONS='true';
    process.env.MEMES='true';
    calls.length=0;
    await pg.exec('DELETE FROM groups; DELETE FROM receipts;');
    await query(`INSERT INTO groups(id,title,member,selected,active,next_at,forum,dest_thread)
      VALUES($1,'synthetic',true,true,true,$2,true,55)`,[gid,t+30*DAY]);
    await query('INSERT INTO authors(gid,uid,since_at) VALUES($1,$2,$3)',[gid,uid,t-60]);
  });

  await suite.test('partial delivery, repeated requests, restart, priority and topic routing',async()=>{
    const job=await create();
    const extra={pending_art:[scene,scene,meme],illustrations:[{topic:'Часы',jpeg}]};
    assert.equal((await post(job,extra)).status,'sent');
    assert.equal((await post(job,extra)).status,'stale');
    assert.equal(calls.length,1);
    assert.ok(calls[0].body instanceof FormData);
    assert.deepEqual(await query('SELECT mid FROM messages'),[]);
    const encrypted=await artRows();
    assert.equal(encrypted.length,2);
    assert.ok(encrypted.every(row=>row.state==='queued'&&!row.body.includes('clock')));
    assert.equal((await claim()).status,'idle');
    t+=600;
    await ddl('late-art.sql');
    assert.equal((await create('next')).id,'next');
    const claim_key='a'.repeat(32);
    const art=await claim({claim_key});
    assert.equal(art.status,'art');
    assert.deepEqual(art.art,scene);
    assert.deepEqual(await claim({claim_key}),art);
    assert.equal((await artRows())[0].attempts,1);
    assert.equal((await run(handle(art,'art_heartbeat'))).status,'ok');
    assert.equal((await draw(art)).status,'sent');
    assert.equal((await draw(art)).status,'stale');
    assert.equal(calls[1].method,'sendPhoto');
    const form=calls[1].body;
    assert.equal(form.get('chat_id'),gid);
    assert.equal(form.get('message_thread_id'),'55');
    assert.deepEqual(JSON.parse(form.get('reply_parameters')),{message_id:147,allow_sending_without_reply:false});
    assert.equal(form.get('photo').type,'image/jpeg');
    assert.equal(form.has('caption'),false);
    assert.equal((await artRows())[0].body,null);
    const second=await claim();
    assert.deepEqual(second.art,meme);
    assert.equal((await draw(second)).status,'sent');
    assert.equal(calls.length,3);
  });

  await suite.test('ambiguous parent or missing message id never activates pending images',async()=>{
    const job=await create();
    assert.equal((await post(job,{}, {send:async()=>({})})).status,'unknown');
    assert.deepEqual(await artRows(),[]);
    t+=601;
    assert.equal((await claim()).status,'idle');
  });

  await suite.test('ambiguous photo send never replays text or picture',async()=>{
    await post(await create());
    t+=601;
    const art=await claim();
    const uncertain=await draw(art,{send:async()=>{throw Error('timeout');}});
    assert.equal(uncertain.status,'unknown');
    assert.equal((await draw(art)).status,'stale');
    t+=600;
    assert.equal((await claim()).status,'idle');
    assert.equal((await artRows())[0].body,null);
    assert.equal((await query("SELECT state FROM jobs WHERE id='issue'"))[0].state,'sent');
    assert.equal(calls.length,1);
  });

  await suite.test('loss of a DB commit after sending leaves a durable sending marker',async()=>{
    await post(await create());
    t+=600;
    const art=await claim();
    let counter=0;
    const crashing=fn=>db(async q=>{
      const result=await fn(q);
      if(++counter===2)throw Error('restart');
      return result;
    });
    await assert.rejects(draw(art,{db:crashing}),/restart/);
    assert.equal((await artRows())[0].state,'sending');
    t+=91;
    assert.equal((await claim()).status,'idle');
    assert.equal((await artRows())[0].state,'unknown');
    assert.equal(calls.length,2);
  });

  await suite.test('Telegram rate limit preserves the JPEG without regeneration',async()=>{
    await post(await create());
    t+=600;
    const art=await claim();
    const blocked=await draw(art,{send:async()=>{throw Object.assign(Error(),{code:429,retry:80});}});
    assert.equal(blocked.status,'queued');
    t+=79;
    assert.equal((await claim()).status,'idle');
    t++;
    const retry=await claim();
    assert.equal(retry.art.jpeg,jpeg);
    assert.equal((await draw(retry)).status,'sent');
  });

  await suite.test('Telegram rejection of rich text keeps the prepared JPEG for a reply',async()=>{
    const job=await create();
    const result=await post(job,{pending_art:[],illustrations:[{topic:'Часы',jpeg}]},{
      send:async(method,body)=>{
        if(body instanceof FormData)throw Object.assign(Error(),{code:400});
        return send(method,body);
      }
    });
    assert.equal(result.status,'sent');
    const photo=await claim();
    assert.equal(photo.art.jpeg,jpeg);
    assert.equal((await draw(photo)).status,'sent');
    assert.deepEqual(calls.map(x=>x.method),['sendRichMessage','sendPhoto']);
  });

  await suite.test('source expiry and bounded retries remain effective across restarts',async()=>{
    const job=await create();
    await query('UPDATE messages SET expires=$1',[t+900]);
    await post(job);
    t+=600;
    const art=await claim();
    assert.equal(art.expires,t+300);
    t+=181;
    const resumed=await claim();
    assert.equal(resumed.id,art.id);
    assert.notEqual(resumed.lease,art.lease);
    assert.equal((await draw(art)).status,'stale');
    assert.equal((await run(handle(resumed,'art_defer',{retry_after:120}))).status,'failed');
    t+=120;
    assert.equal((await claim()).status,'idle');
    assert.deepEqual(await artRows(),[]);
  });

  await suite.test('three failed generation attempts do not pause, overwrite or requeue the text',async()=>{
    await post(await create());
    t+=600;
    for(const [next,status] of [[600,'queued'],[3600,'queued'],[0,'failed']]){
      const art=await claim();
      assert.equal(art.status,'art');
      assert.equal((await run(handle(art,'art_defer'))).status,status);
      if(next){
        t+=next-1;
        assert.equal((await claim()).status,'idle');
        t++;
      }
    }
    assert.equal((await artRows())[0].body,null);
    assert.equal((await claim()).status,'idle');
    assert.equal((await query("SELECT state FROM jobs WHERE id='issue'"))[0].state,'sent');
    assert.equal((await create('next')).id,'next');
    assert.equal(calls.length,1);
  });

  await suite.test('a pause during generation prevents a late publication',async()=>{
    await post(await create());
    t+=600;
    const art=await claim();
    await query("INSERT INTO receipts(id,expires) VALUES('dg:hold:manual',$1)",[t+700]);
    assert.equal((await run(handle(art,'art_heartbeat'))).status,'stale');
    assert.equal((await draw(art)).status,'stale');
    t+=600;
    assert.equal((await claim()).status,'idle');
    t+=101;
    assert.equal((await draw(await claim())).status,'sent');
    assert.equal(calls.length,2);
  });

  for(const [name,sql] of [
    ['moving to a different topic','UPDATE groups SET dest_thread=77'],
    ['stopping collection','UPDATE groups SET active=false'],
    ['changing the audience',"UPDATE groups SET dest='owner'"],
    ['removing an author','DELETE FROM authors'],
    ['excluding an author',"INSERT INTO author_exclusions VALUES('-101','33')"],
    ['deleting the group','DELETE FROM groups']
  ]){
    await suite.test('cancellation when '+name,async()=>{
      await post(await create());
      t+=600;
      const art=await claim();
      await query(sql);
      assert.deepEqual(await artRows(),[]);
      assert.equal((await draw(art)).status,'stale');
      assert.equal(calls.length,1);
    });
  }

  await suite.test('owner changes cannot redirect an existing scene',async()=>{
    await query("UPDATE groups SET dest='owner',dest_thread=NULL");
    await post(await create());
    t+=600;
    assert.equal((await claim({},{owner:'99'})).status,'idle');
    assert.equal((await artRows())[0].state,'failed');
  });

  await suite.test('the original owner receives an unthreaded reply, no group identifier',async()=>{
    await query("UPDATE groups SET dest='owner'");
    await post(await create());
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const form=calls[1].body;
    assert.equal(form.get('chat_id'),owner);
    assert.equal(form.has('message_thread_id'),false);
    assert.equal(JSON.parse(form.get('reply_parameters')).message_id,147);
  });

  await suite.test('disabling memes cancels only the remaining meme images',async()=>{
    await post(await create(),{pending_art:[scene,meme]});
    t+=600;
    process.env.MEMES='false';
    const art=await claim();
    assert.deepEqual(art.art,scene);
    assert.equal((await draw(art)).status,'sent');
    assert.equal((await claim()).status,'idle');
    assert.deepEqual((await artRows()).map(row=>row.slot),[scene.slot]);
  });

  await suite.test('switches also apply to already generated incoming data',async()=>{
    process.env.ILLUSTRATIONS='false';
    process.env.MEMES='false';
    const job=await create();
    assert.equal(job.illustrations,false);
    assert.equal(job.meme_gallery,false);
    await post(job,{pending_art:[scene,meme],illustrations:[{topic:'Часы',jpeg}]});
    assert.equal(calls[0].body instanceof FormData,false);
    assert.deepEqual(await artRows(),[]);
  });
});
