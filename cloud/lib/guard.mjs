import {ui, localTime} from './i18n.mjs';
import {DAY,keyboard} from './base.mjs';

// All of these operations run inside the regular digest_lock transaction.
// Non-numeric receipt IDs cannot collide with Telegram update IDs. Reuse the
// existing unique key and scheduled expiry for bounded retry state.
const holdIds=['dg:hold:manual','dg:hold:quota','dg:hold:codex'];
const attempts=id=>[1,2,3].map(n=>'dg:try:'+n+':'+id);
export const MAX_ATTEMPTS=3;
const retention=9*DAY; // longer than either a job or its source messages
export const later=[ui.snooze,'digest_later'];
export const moscow=t=>localTime(t,'Europe/Moscow')+ui.msk;
export const resume=hold=>[ui.resume,'digest_resume:'+hold.defer_until];

export async function readHold(q,t){
  const [row]=await q('SELECT id,expires FROM receipts WHERE id IN ($1,$2,$3) AND expires>$4 ORDER BY expires DESC LIMIT 1',[...holdIds,t]);
  return row?{defer_reason:row.id.slice('dg:hold:'.length),defer_until:Number(row.expires)}:null;
}

export async function holdQueue(q,t,reason){
  const id='dg:hold:'+reason;
  if(!holdIds.includes(id))throw Error('Invalid pause');
  await q('DELETE FROM receipts WHERE id IN ($1,$2,$3)',holdIds);
  await q('INSERT INTO receipts(id,expires) VALUES($1,$2)',[id,t+DAY]);
  // Only release leases that are definitely pre-send. A sending marker can
  // represent an already delivered post with a missing acknowledgement.
  const stopped=await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=0,note='Пауза очереди' WHERE state='running' RETURNING id");
  for(const job of stopped)await refundAttempt(q,job.id);
  return {defer_reason:reason,defer_until:t+DAY};
}

export async function resumeQueue(q,t,until){
  const current=await readHold(q,t);
  if(!current||String(current.defer_until)!==until)return false;
  await q('DELETE FROM receipts WHERE id IN ($1,$2,$3)',holdIds);
  // A Telegram retry_after or a technical backoff must not be bypassed.
  await q("UPDATE jobs SET lease_end=0 WHERE state='queued' AND note IN ('Облачная модель: повтор через сутки','Лимит модели') AND lease_end<=$1",[current.defer_until]);
  return true;
}

export async function attemptNumber(q,id){
  const keys=attempts(id);
  const rows=await q('SELECT id FROM receipts WHERE id IN ($1,$2,$3)',keys);
  return Math.max(0,...rows.map(row=>keys.indexOf(row.id)+1));
}

export async function reserveAttempt(q,id,t){
  const n=await attemptNumber(q,id);
  if(n>=MAX_ATTEMPTS)return false;
  await q('INSERT INTO receipts(id,expires) VALUES($1,$2)',[attempts(id)[n],t+retention]);
  return true;
}

export async function refundAttempt(q,id){
  const n=await attemptNumber(q,id);
  if(n)await q('DELETE FROM receipts WHERE id=$1',[attempts(id)[n-1]]);
}

export async function resetAttempts(q,id){
  // Only an explicit, confirmed owner retry starts a new bounded cycle.
  await q('DELETE FROM receipts WHERE id IN ($1,$2,$3,$4,$5)',
    [...attempts(id),'dg:notice:hold:'+id,'dg:notice:failed:'+id]);
}

// Send strictly to the owner, never echo exception strings or user content.
// Persist the dedup marker BEFORE contacting Telegram. An ambiguous timeout
// must not generate another alert or put a finished job back in the queue.
const problems={
  quota:ui.quotaNotice,codex:ui.cloudNotice,
  memory:ui.memoryNotice,inference_timeout:ui.timeoutNotice,
  service:ui.connectionNotice,model:ui.modelNotice,
  engine_error:ui.digestNotice,lost:ui.workerNotice,
  rejected:ui.rejectedNotice,
  unknown:ui.unknownNotice,
  throttled:ui.throttledNotice,changed:ui.changedNotice
};
export async function prepareNotice(q,notices,t,job,problem,hold=null,terminal=true){
  const key='dg:notice:'+(terminal?'failed:':'hold:')+job.id;
  const rows=await q('INSERT INTO receipts(id,expires) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',[key,t+retention]);
  if(!rows.length)return;
  const lines=[ui.periodEnd+moscow(Number(job.b))+'.',
    Object.hasOwn(problems,problem)?problems[problem]:problems.engine_error];
  if(terminal)lines.push(ui.autoStopped);
  if(hold)lines.push(ui.deferred+moscow(hold.defer_until)+ui.collectContinues);
  notices.push({text:lines.join('\n'),reply_markup:keyboard([
    [[ui.openGroup,'show:'+job.gid+':0'],[ui.menu,'home']],[later]
  ])});
}

export async function dispatchNotices(notices,owner,send){
  if(!/^[1-9]\d{0,15}$/.test(owner))return;
  for(const notice of notices.splice(0)){
    try { await send('sendMessage',{chat_id:owner,...notice},4500); }
    catch { /* Delivery status remains visible in the owner's statistics. */ }
  }
}
