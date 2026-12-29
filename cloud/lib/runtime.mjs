import http from 'node:http';
import {DAY, match, now} from './base.mjs';
import {handleUpdate} from './bot.mjs';
import {refreshForums} from './forum.mjs';
import {readHold} from './guard.mjs';
import {lookupGroup, repairPending} from './participants.mjs';
import {workerAction} from './queue.mjs';

const ops = new Set([
  'claim', 'status', 'probe', 'outcome', 'image', 'page', 'pause',
  'heartbeat', 'defer', 'checkpoint', 'finish', 'art_heartbeat', 'art_finish', 'art_defer'
]);
const allowedUpdates = ['message', 'edited_message', 'my_chat_member', 'callback_query'];
const maxBody = 3 * 1024 * 1024;
const staleCursor = 6 * DAY;

/** Telegram can choose a fresh random update_id after a week without updates.
 * Forget the cursor before then. Telegram retains at most 24 hours of events. */
async function offset(q, t) {
  const [row] = await q('SELECT next_update, committed_at FROM digest_poll WHERE id=1');
  if (!row) throw Error('unbound_database');
  return Number(row.committed_at) > t - staleCursor ? Number(row.next_update) : 0;
}

export async function bindInstallation({db, c, owner, botId}) {
  return db(async q => {
    const [existing] = await q('SELECT binding FROM digest_poll WHERE id=1');
    if (!existing) {
      await q('INSERT INTO digest_poll(id,binding) VALUES (1,$1)',
        [c.seal('installation', {botId, owner})]);
      return;
    }
    // A changed owner/bot must never gain access to data left in a reused volume.
    const saved = c.read('installation', existing.binding);
    if (saved.botId !== botId || saved.owner !== owner) throw Error('identity_mismatch');
  });
}

function isPrivateStranger(update, owner) {
  const cb = update.callback_query, msg = update.message || update.edited_message;
  return (cb && (String(cb.from?.id) !== owner ||
                 String(cb.message?.chat?.id) !== owner || cb.message.chat.type !== 'private')) ||
    (msg?.chat?.type === 'private' && (String(msg.from?.id) !== owner || String(msg.chat.id) !== owner));
}

export async function processUpdate(update, ctx) {
  const {db, c, owner, botId, send, clock=now, log=()=>{}} = ctx;
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) throw Error('invalid_update');
  const ignore = isPrivateStranger(update, owner);
  const change = update.my_chat_member;
  if (!ignore && change?.chat?.type === 'group' && ['left', 'kicked'].includes(change.new_chat_member?.status)) {
    await refreshForums(db, c, clock(), botId, send, true, String(change.chat.id));
  }
  const directory = ignore ? undefined : await lookupGroup(update, owner, botId, send, db);
  const reply = await db(async q => {
    const t = clock();
    if (update.update_id < await offset(q, t)) return;
    const result = ignore ? null : await handleUpdate(q, update, {owner, c, t, directory});
    // Commit input, deduplication and the next Telegram offset as one operation.
    await q('UPDATE digest_poll SET next_update=$1, committed_at=$2 WHERE id=1', [update.update_id + 1, t]);
    return result;
  });
  if (!reply) return;
  // Menu replies are best effort. A failure after commit must not replay a command.
  try {
    if (reply.refreshChat) {
      await refreshForums(db, c, clock(), botId, send, true, reply.refreshChat);
    } else if (reply.leaveGroup) {
      await send('leaveChat', {chat_id:reply.leaveGroup});
    } else {
      if (update.callback_query) {
        await send('answerCallbackQuery', {callback_query_id:update.callback_query.id}).catch(()=>{});
      }
      await send('sendMessage', {chat_id:owner, ...reply});
    }
  } catch {
    log('control_reply_failed');
  }
}

export async function pollOnce(ctx) {
  const {db, send, clock=now} = ctx;
  const next = await db(q => offset(q, clock()));
  const updates = await send('getUpdates', {
    offset:next, allowed_updates:allowedUpdates, limit:25, timeout:25
  }, 35000);
  if (!Array.isArray(updates)) throw Error('invalid_updates');
  for (const update of updates) {
    await processUpdate(update, ctx);
    ctx.onPoll?.();
  }
  ctx.onPoll?.();
}

export async function verifyBot(send) {
  const info = await send('getWebhookInfo', {});
  if (info?.url !== '') throw Error('webhook_active');
  const me = await send('getMe', {});
  if (!me?.is_bot || !Number.isSafeInteger(me.id) || me.id <= 0) throw Error('invalid_bot');
  return String(me.id);
}

async function work(input, ctx) {
  const {db, c, owner, botId, send, fetchImage, clock=now} = ctx;
  const t = clock();
  if (input.op === 'claim') {
    const hold = await db(q => readHold(q, t));
    if (hold) return {status:'idle', ...hold};
    await repairPending(db, c, t, botId, send);
    await refreshForums(db, c, t, botId, send);
  }
  const result = await workerAction(input, {db, c, t:clock(), owner, send, fetchImage, log:ctx.log});
  if (input.op === 'probe' || input.op === 'status') Object.assign(result, {enabled:true, active_worker:'linux'});
  return result;
}

function respond(res, status, value) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store'});
  res.end(JSON.stringify(value));
}

async function handle(req, res, ctx) {
  if (req.method === 'GET' && req.url === '/healthz') {
    const ok = ctx.healthy?.() ?? true;
    return respond(res, ok ? 200 : 503, {ok});
  }
  if (req.url !== '/api/worker' || req.method !== 'POST') return respond(res, 404, {});
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ') || !match(ctx.workerKey, auth.slice(7))) {
    return respond(res, 403, {});
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      req.headers['content-encoding']) return respond(res, 415, {});
  if (Number(req.headers['content-length']) > maxBody) return respond(res, 413, {});
  let bytes = 0;
  const parts = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBody) return respond(res, 413, {});
    parts.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(parts)));
  } catch {
    return respond(res, 400, {});
  }
  if (!ops.has(input?.op)) return respond(res, 400, {});
  if (bytes > 131072 && !['finish', 'art_finish'].includes(input.op)) return respond(res, 413, {});
  const result = await work(input, ctx);
  respond(res, 200, result);
}

/** The worker interface is internal to the Compose network. Do not publish this port. */
export function createServer(ctx) {
  if (typeof ctx.workerKey !== 'string' || ctx.workerKey.length < 32) throw Error('weak_worker_key');
  return http.createServer({requestTimeout:30000, headersTimeout:10000, maxHeaderSize:4096}, (req, res) => {
    handle(req, res, ctx).catch(() => {
      ctx.log?.('worker_request_failed');
      if (!res.headersSent) respond(res, 503, {status:'unavailable'});
      else res.destroy();
    });
  });
}
