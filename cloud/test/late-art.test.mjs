import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {cipher,DAY} from '../lib/base.mjs';
import {workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';

// Synthetic messages, a synthetic JPEG envelope and no external network calls.
const owner='11',gid='-101',uid='33';
const scene={issue:'issue',slot:'art:0',style:'gazette',scene:'A juggler balances two blue clocks.'};
const meme={issue:'issue',slot:'meme:0',style:'gazette',scene:'A cartoon goose.'};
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
  function rich(body){return JSON.parse(body.get('rich_message'));}
  const send=async(method,body)=>{
    calls.push({method,body});
    assert.ok(['sendRichMessage','editMessageText'].includes(method));
    const data=body instanceof FormData?rich(body):body.rich_message;
    const chat=body instanceof FormData?body.get('chat_id'):body.chat_id;
    const photos=[...(data.html||'').matchAll(/tg:\/\/photo\?id=(\w+)/g)].map(([,id])=>({
      type:'photo',photo:[{file_id:'telegram_'+id}]
    }));
    if(method==='editMessageText'){
      assert.equal(body.get('message_id'),'147');
      assert.equal(body.has('reply_parameters'),false);
      assert.equal(body.has('message_thread_id'),false);
    }
    const blocks=data.html?.includes('<tg-slideshow>')?
      [...photos.slice(0,-2),{type:'slideshow',blocks:photos.slice(-2)}]:photos;
    return {message_id:147,chat:{id:chat},rich_message:{blocks}};
  };
  let t=1700000000;
  const run=(input,overrides={})=>workerAction(input,{db,c,t,owner,send,...overrides});
  const claim=(options={},overrides)=>run({op:'claim',...options},overrides);
  const post=(job,extra={},overrides)=>run(handle(job,'finish',{items,pending_art:[scene],...extra}),overrides);
  const draw=(job,overrides)=>run(handle(job,'art_finish',{jpeg}),overrides);
  const artRows=()=>query('SELECT * FROM late_art ORDER BY slot');
  const create=async(id='issue',source=gid)=>{
    await seedMessages(pg,c,gid,uid,t-10,51,source);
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
    const extra={pending_art:[scene,scene,meme],memes:[{sourceId:1001,caption:'Гусь спешит'}]};
    assert.equal((await post(job,extra)).status,'sent');
    assert.equal((await post(job,extra)).status,'stale');
    assert.equal(calls.length,1);
    assert.ok(calls[0].body.rich_message.markdown.includes('Часы'));
    assert.deepEqual(await query('SELECT mid FROM messages'),[]);
    const encrypted=await artRows();
    assert.equal(encrypted.length,1);
    assert.ok(encrypted.every(row=>row.state==='queued'&&!row.body.includes('clock')&&!row.body.includes('Часы')));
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
    assert.equal(calls[1].method,'editMessageText');
    const form=calls[1].body;
    assert.equal(form.get('chat_id'),gid);
    assert.equal(form.get('late0').type,'image/jpeg');
    assert.ok(rich(form).html.includes('<h2>Часы</h2>\n\n<img src="tg://photo?id=late0"/>'));
    assert.ok((await artRows())[0].body);
    const second=await claim();
    assert.deepEqual(second.art,meme);
    assert.equal((await draw(second)).status,'sent');
    assert.equal(calls.length,3);
    const updated=rich(calls[2].body);
    assert.equal(updated.media.length,2);
    assert.equal(updated.media[0].media.media,'telegram_late0');
    assert.ok(updated.html.includes('<figure>'));
    assert.ok(updated.html.includes('Гусь спешит'));
    assert.ok(updated.html.includes(process.env.BOT_LANGUAGE==='en'?'Memes of the day':'Мемы дня'));
    assert.equal((await artRows())[0].body,null);
  });

  await suite.test('unconfirmed publication cannot activate the template before a confirmed retry',async()=>{
    const job=await create();
    assert.equal((await post(job,{}, {send:async()=>({})})).status,'queued');
    assert.deepEqual(await artRows(),[]);
    t+=601;
    const retried=await claim();
    assert.equal(retried.status,'job');
    assert.equal((await post(retried)).status,'sent');
    assert.equal((await artRows()).length,1);
  });

  await suite.test('ambiguous edits use the same parent and cached JPEG on retry',async()=>{
    await post(await create());
    t+=601;
    const art=await claim();
    const uncertain=await draw(art,{send:async(method,body)=>{
      await send(method,body);
      throw Error('timeout');
    }});
    assert.equal(uncertain.status,'queued');
    assert.equal((await draw(art)).status,'stale');
    t+=600;
    const retry=await claim();
    assert.equal(retry.art.jpeg,jpeg);
    assert.equal((await draw(retry)).status,'sent');
    assert.equal((await artRows())[0].body,null);
    assert.equal((await query("SELECT state FROM jobs WHERE id='issue'"))[0].state,'sent');
    assert.deepEqual(calls.map(x=>x.method),['sendRichMessage','editMessageText','editMessageText']);
    assert.deepEqual(rich(calls[1].body),rich(calls[2].body));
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
    const retry=await claim();
    assert.equal(retry.art.jpeg,jpeg);
    assert.equal((await draw(retry)).status,'sent');
    assert.equal((await artRows())[0].body,null);
    assert.equal(calls.length,3);
    assert.deepEqual(rich(calls[1].body),rich(calls[2].body));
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

  await suite.test('Telegram rejection of rich text keeps the prepared JPEG for an edit',async()=>{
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
    assert.deepEqual(calls.map(x=>x.method),['sendRichMessage','editMessageText']);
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

  await suite.test('the original owner receives an edit without a group identifier',async()=>{
    await query("UPDATE groups SET dest='owner'");
    await post(await create());
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const form=calls[1].body;
    assert.equal(form.get('chat_id'),owner);
    assert.equal(form.has('message_thread_id'),false);
    assert.equal(form.get('message_id'),'147');
  });

  await suite.test('disabling memes cancels only the remaining meme images',async()=>{
    await post(await create(),{pending_art:[scene,meme],memes:[{sourceId:1001,caption:'Гусь'}]});
    t+=600;
    process.env.MEMES='false';
    const art=await claim();
    assert.deepEqual(art.art,scene);
    assert.equal((await draw(art)).status,'sent');
    assert.equal((await claim()).status,'idle');
    assert.equal((await artRows())[0].body,null);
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

  await suite.test('missing file_id uses sealed JPEG and preserves links and captions',async()=>{
    await query("UPDATE groups SET telegram_id='-1001234567890'");
    const job=await create('issue','-1001234567890');
    const res=await post(job,{pending_art:[meme],illustrations:[{topic:'Часы',jpeg}],
      memes:[{sourceId:1001,caption:'Только мем'}]},{send:async()=>({message_id:147})});
    assert.equal(res.status,'sent');
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const form=calls[0].body;
    assert.equal(form.get('illustration1').type,'image/jpeg');
    assert.equal(form.get('late0').type,'image/jpeg');
    assert.equal(form.get('chat_id'),'-1001234567890');
    assert.ok(rich(form).html.includes('https://t.me/c/1234567890/1000'));
    assert.ok(rich(form).html.includes('https://t.me/c/1234567890/1001'));
    assert.ok(rich(form).html.includes('Только мем'));
  });

  await suite.test('acknowledged edits survive another failed render and a no-change replay',async()=>{
    const tasks=[scene,meme,{...meme,slot:'meme:1'}];
    await post(await create(),{pending_art:tasks,memes:[
      {sourceId:1001,caption:'Гусь спешит'},{sourceId:1002,caption:'Пингвин'}
    ]});
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const goose=await claim();
    assert.equal((await run(handle(goose,'art_defer',{detail:'limit'}))).status,'queued');
    const penguin=await claim();
    const timeout={send:async()=>{throw Object.assign(Error(),{name:'TimeoutError'});}};
    assert.equal((await draw(penguin,timeout)).status,'queued');
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const latest=rich(calls.at(-1).body);
    assert.equal(latest.media.length,3);
    assert.equal(latest.media.find(x=>x.id==='late0').media.media,'telegram_late0');
    assert.ok(latest.html.includes('<tg-slideshow>'));
    const replay=await claim();
    assert.equal(replay.art.jpeg,jpeg);
    const unchanged={send:async(method,body)=>{
      assert.equal(method,'editMessageText');
      assert.equal(rich(body).html,latest.html);
      throw Object.assign(Error(),{code:400,notModified:true});
    }};
    assert.equal((await draw(replay,unchanged)).status,'sent');
    assert.equal((await artRows())[0]?.body??null,null);
    assert.equal((await artRows())[0].state,'sent');
  });

  await suite.test('no guessing when legacy theme is ambiguous or caption was filtered',async()=>{
    await post(await create(),{items:[...items,{...items[0],id:1001,topic:'Встреча'}],pending_art:[scene,meme],
      memes:[{sourceId:2000,caption:'Нет источника'}]});
    t+=600;
    assert.equal((await claim()).status,'idle');
    assert.equal((await artRows())[0]?.body??null,null);
  });

  await suite.test('a reordered drawing plan selects the exact escaped heading',async()=>{
    const second={...items[0],id:1001,topic:'Cats & dogs',text:'Cats win again.'};
    await post(await create(),{items:[...items,second],pending_art:[{...scene,topic:second.topic}]});
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const html=rich(calls[1].body).html;
    assert.ok(html.includes('<h2>Cats &amp; dogs</h2>\n\n<img src="tg://photo?id=late0"/>'));
    assert.equal(html.includes('<h2>Часы</h2>\n\n<img'),false);
  });

  await suite.test('a closed topic cannot receive an in-flight edit',async()=>{
    await post(await create());
    t+=600;
    const art=await claim();
    await query("INSERT INTO forum_topics(gid,thread,closed) VALUES($1,55,true)",[gid]);
    assert.equal((await draw(art)).status,'stale');
    assert.equal(calls.length,1);
  });

  await suite.test('legacy standalone reply tasks are purged without sending messages',async()=>{
    await post(await create());
    await query("UPDATE late_art SET slot='art:0',body='legacy'");
    t+=600;
    assert.equal((await claim()).status,'idle');
    assert.deepEqual(await artRows(),[]);
    assert.equal(calls.length,1);
  });

  await suite.test('a changed post id invalidates the encrypted edit',async()=>{
    await post(await create());
    await query("UPDATE jobs SET sent_id=148");
    t+=600;
    assert.equal((await claim()).status,'idle');
    assert.equal((await artRows())[0].body,null);
    assert.equal(calls.length,1);
  });

  await suite.test('a rate limit on the last try also delays the next illustration',async()=>{
    await post(await create(),{pending_art:[scene,meme],memes:[{sourceId:1001,caption:'Goose'}]});
    t+=600;
    const limited={send:async()=>{throw Object.assign(Error(),{code:429,retry:90});}};
    for(const result of ['queued','queued','failed']){
      const current=await claim();
      assert.equal(current.art.slot,scene.slot);
      assert.equal((await draw(current,limited)).status,result);
      t+=89;
      assert.equal((await claim()).status,'idle');
      t++;
    }
    const last=await claim();
    assert.equal(last.art.slot,meme.slot);
    assert.equal((await draw(last)).status,'sent');
    assert.equal(rich(calls.at(-1).body).media.length,1);
  });

  await suite.test('a standalone meme carousel keeps its localized title',async()=>{
    const memes=[{sourceId:1001,caption:'Goose',jpeg},{sourceId:1002,caption:'Penguin'}];
    await post(await create(),{quiet:true,items:[],pending_art:[{...meme,slot:'meme:1'}],memes});
    const original=rich(calls[0].body).html.split('\n')[0];
    assert.equal(original,process.env.BOT_LANGUAGE==='en'?'<h1>Memes of the day</h1>':'<h1>Мемы дня</h1>');
    t+=600;
    assert.equal((await draw(await claim())).status,'sent');
    const changed=rich(calls[1].body);
    assert.equal(changed.html.split('\n')[0],original);
    assert.ok(changed.html.includes('<tg-slideshow>'));
    assert.equal(changed.media.length,2);
    assert.equal(changed.media[0].media.media,'telegram_meme1');
  });

  await suite.test('an irrecoverable edit never falls back to a reply',async()=>{
    await post(await create());
    t+=600;
    const res=await draw(await claim(),{send:async(method,body)=>{
      await send(method,body);
      throw Object.assign(Error(),{code:403});
    }});
    assert.equal(res.status,'failed');
    assert.equal((await artRows())[0].body,null);
    assert.deepEqual(calls.map(x=>x.method),['sendRichMessage','editMessageText']);
    t+=7200;
    assert.equal((await claim()).status,'idle');
  });
});
