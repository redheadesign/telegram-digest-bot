// Run from the repository root. No live bot, model account or user database.
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {cipher,DAY} from '../cloud/lib/base.mjs';
import {createServer,bindInstallation,processUpdate} from '../cloud/lib/runtime.mjs';
import {PGlite} from '../cloud/node_modules/@electric-sql/pglite/dist/index.js';

const pg=await PGlite.create();
const db=run=>pg.transaction(tx=>run(async(q,args=[])=> (await tx.query(q,args)).rows));
const c=cipher(randomBytes(32).toString('base64'));
const workerKey=randomBytes(32).toString('hex');
const owner='11', botId='22', gid='-100987';
const en=process.env.BOT_LANGUAGE==='en';
let t=Math.floor(Date.now()/1000), seq=1;
const posts=[];
let interrupted=false;
const send=async(method,body)=>{
  assert.notEqual(method,'sendPhoto');
  if(method==='sendRichMessage'&&!interrupted){
    interrupted=true;
    t+=601; // Advance only the test clock for the next worker poll.
    throw new TypeError('simulated dropped connection');
  }
  if (method==='sendRichMessage'||method==='editMessageText') posts.push({method,body});
  if (method==='editMessageText') return {
    message_id:501,chat:{id:gid},rich_message:{blocks:[{type:'photo',photo:[{file_id:'telegram_photo'}]}]}
  };
  return {message_id:501};
};
const ctx={db,c,owner,botId,workerKey,send,clock:()=>t};
const server=createServer(ctx);
async function worker(step){
  const child=spawn(process.env.PYTHON || 'python',['-B',fileURLToPath(new URL('pipeline.py',import.meta.url)),step],{
    env:{...process.env, BOT_LANGUAGE:en?'en':'ru', WORKER_URL:'http://127.0.0.1:'+server.address().port+'/api/worker',
      MEMES:'false', ILLUSTRATIONS:'true', CLOUD_PREVIEWS:'false', AI_PROVIDER:'openai'},
    stdio:['pipe','inherit','inherit']
  });
  const result=once(child,'exit');
  child.stdin.end(workerKey+'\n');
  assert.equal((await result)[0],0);
}
try {
  for (const file of ['schema.sql','late-art.sql']) await pg.exec(await readFile(new URL('../cloud/'+file,import.meta.url),'utf8'));
  await bindInstallation(ctx);
  await pg.query('INSERT INTO groups(id,title,selected,member,active,history_from,next_at) VALUES($1,$2,true,true,true,$3,$4)',
    [gid,c.seal('group:'+gid,'Fixture'),t-500,t+DAY]);
  for(let i=0;i<51;i++){
    const u={update_id:seq++,message:{chat:{id:Number(gid),type:'supergroup'},date:t-20,message_id:1000+i,
      from:{id:99,first_name:'Test'},text:i?'Спасибо':'Встреча в пятницу'}};
    await processUpdate(u,ctx);
    if(!i)await processUpdate(u,ctx);
  }
  assert.equal((await pg.query('select * from messages')).rows.length,51);
  await pg.query('INSERT INTO jobs(id,gid,a,b,expires,manual) VALUES($1,$2,$3,$4,$5,true)',
    ['example',gid,t-60,t,t+7*DAY]);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  await worker('digest');
  assert.equal(interrupted,true);
  assert.deepEqual(posts.map(p=>p.method),['sendRichMessage']);
  assert.ok(posts[0].body.rich_message.markdown.includes(en?'Friday':'пятницу'));
  assert.equal((await pg.query('select * from messages')).rows.length,0);
  assert.equal((await pg.query('select * from late_art')).rows.length,1);
  t+=601;
  await worker('retry');
  await worker('again');
  assert.deepEqual(posts.map(p=>p.method),['sendRichMessage','editMessageText']);
  const form=posts[1].body;
  assert.equal(form.get('message_id'),'501');
  assert.equal(form.get('chat_id'),gid);
  assert.equal(form.has('reply_parameters'),false);
  assert.ok(form.get('late0').size>100);
  const rich=JSON.parse(form.get('rich_message'));
  assert.ok(rich.html.includes(en?'Friday':'пятницу'));
  assert.ok(rich.html.includes('tg://photo?id=late0'));
  assert.equal(rich.media[0].media.media,'attach://late0');
  assert.equal((await pg.query('select * from late_art where body is not null')).rows.length,0);
  console.log((en?'en':'ru')+' · 51 posts → automatic retry → one digest → original post edited, no reply');
} finally {
  server.close();
  await pg.close();
}
