import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {DAY, cipher} from '../lib/base.mjs';
import {bindInstallation, createServer, pollOnce, processUpdate, verifyBot} from '../lib/runtime.mjs';

// Only generated fixtures are used. The HTTP client never leaves loopback.
const script = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
const pg = new PGlite();
const db = run => pg.transaction(tx => run(async (q,p=[]) => (await tx.query(q,p)).rows));
const c = cipher(randomBytes(32).toString('base64'));
const workerKey = randomBytes(32).toString('hex');
const owner = '11', botId = '20';
const ctx = {db, c, owner, botId, workerKey, send:async()=>{throw Error('unexpected network call');}};
const start = (update_id, id=11) => ({
  update_id, message:{from:{id}, chat:{type:'private', id}, text:'/start'}
});

before(async () => {
  for (let i=0; i<2; i++) {
    await pg.exec(await script('schema.sql'));
    await pg.exec(await script('late-art.sql'));
  }
  await bindInstallation(ctx);
});
after(async () => pg.close());

test('a volume is bound to the same owner, bot and encryption key', async () => {
  await bindInstallation(ctx);
  await assert.rejects(bindInstallation({...ctx, owner:'12'}));
  await assert.rejects(bindInstallation({...ctx, botId:'21'}));
  await assert.rejects(bindInstallation({...ctx, c:cipher(randomBytes(32).toString('base64'))}));
  await bindInstallation(ctx);
});

test('webhook conflict is reported without modifying registration or polling', async () => {
  await assert.rejects(verifyBot(async method => {
    assert.equal(method, 'getWebhookInfo');
    return {url:'https://example.test/other'};
  }), /webhook_active/);
  assert.equal(await verifyBot(async method => method === 'getMe'
    ? {id:20, is_bot:true} : {url:''}), botId);
});

test('poll cursor survives restarts, covers ignored updates and resets before a week of inactivity', async () => {
  const offsets = [], replies = [];
  let t = 20 * DAY;
  const batches = [[start(81,22),start(82),start(83,22)], [start(82)], [start(6)]];
  const send = async (method, body) => {
    if (method === 'getUpdates') {
      offsets.push(body.offset);
      assert.equal(body.timeout,25);
      assert(body.allowed_updates.includes('my_chat_member'));
      return batches.shift();
    }
    assert.equal(method,'sendMessage');
    replies.push(body.chat_id);
  };
  await pollOnce({...ctx, send, clock:()=>t});
  await bindInstallation(ctx);
  await pollOnce({...ctx, send, clock:()=>t});
  assert.deepEqual(replies, [owner]);
  t += 7 * DAY;
  await pollOnce({...ctx, send, clock:()=>t});
  assert.deepEqual(replies, [owner, owner]);
  assert.deepEqual(offsets, [0,84,0]);
});

test('a cursor failure rolls back both the command and its receipt', async () => {
  const broken = run => db(q => run((s, params) => {
    if (s.startsWith('UPDATE digest_poll')) throw Error('interrupted');
    return q(s, params);
  }));
  const command = start(90);
  await assert.rejects(processUpdate(command, {...ctx, db:broken}), /interrupted/);
  assert.equal((await pg.query("SELECT id FROM receipts WHERE id='90'")).rows.length,0);
  let attempts = 0;
  const send = async () => { attempts++; throw Error('lost acknowledgement'); };
  await processUpdate(command, {...ctx, send});
  await processUpdate(command, {...ctx, send});
  assert.equal(attempts,1);
  assert.equal(Number((await pg.query('SELECT next_update FROM digest_poll')).rows[0].next_update),91);
  await pg.exec(await script('retention.sql'));
});

test('private worker RPC authenticates before parsing and serves minimal health', async () => {
  const server = createServer(ctx);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const call = (body, key=workerKey, type='application/json') => fetch(url+'/api/worker',{
    method:'POST', headers:{authorization:'Bearer '+key,'content-type':type}, body
  });
  try {
    assert.deepEqual(await (await fetch(url+'/healthz')).json(),{ok:true});
    assert.equal((await fetch(url+'/api/worker')).status,404);
    assert.equal((await call('!','bad')).status,403);
    assert.equal((await call('{}', workerKey, 'text/plain')).status,415);
    assert.equal((await call('!')).status,400);
    assert.equal((await call('{"op":"prune_delivered"}')).status,400);
    assert.equal((await call(JSON.stringify({op:'claim', data:'x'.repeat(135000)}))).status,413);
    const response = await call('{"op":"probe"}');
    assert.equal(response.status,200);
    assert.equal((await response.json()).status,'ready');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
