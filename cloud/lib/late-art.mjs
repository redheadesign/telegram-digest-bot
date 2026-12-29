import {DAY,nonce} from './base.mjs';
import {readHold} from './guard.mjs';

const LEASE=180, MAX_TRIES=3;
export const illustrationsEnabled=()=>process.env.ILLUSTRATIONS!=='false';
export const memesEnabled=()=>process.env.MEMES!=='false';
const enabled=slot=>illustrationsEnabled()&&(!slot.startsWith('meme:')||memesEnabled());
const stale={status:'stale'};

export function jpegBytes(value){
  if(typeof value!=='string'||value.length>374000||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))return null;
  const bytes=Buffer.from(value,'base64');
  if(bytes.length<64||bytes.length>280000||bytes[0]!==255||bytes[1]!==216||
     bytes[bytes.length-2]!==255||bytes[bytes.length-1]!==217)return null;
  return bytes;
}

// Bind each encrypted scene to a particular recipient, topic and issue, even
// if the operator changes the owner while the service is offline.
function scope(row,owner){
  const recipient=row.dest==='owner'?String(owner):row.telegram_id||row.gid;
  return JSON.stringify(['late-art',row.id,row.job_id,row.slot,row.dest,recipient,row.dest_thread]);
}

export async function stageArt(q,c,t,owner,job,entries,ready=false){
  if(!illustrationsEnabled()||!Array.isArray(entries))return;
  const expires=Math.min(t+DAY,Number(job.parts_exp),Number(job.expires));
  if(expires<=t)return;
  for(const entry of entries.slice(0,6)){
    const slot=entry?.slot;
    if(typeof slot!=='string'||!/^[a-zA-Z0-9_:-]{1,64}$/.test(slot)||!enabled(slot))continue;
    if(!ready&&(Object.hasOwn(entry,'jpeg')||Buffer.byteLength(JSON.stringify(entry))>16384))continue;
    const id=nonce();
    const body=c.seal(scope({...job,id,job_id:job.id,slot},owner),entry);
    await q(`INSERT INTO late_art(id,job_id,slot,body,lease_end,expires)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(job_id,slot) DO NOTHING`,
      [id,job.id,slot,body,t+(ready?0:600),expires]);
  }
}

// Use only files that were actually attached to a rejected rich message.
export function rejectedPhotos(markdown,files){
  const entries=[];
  for(const [name,bytes] of files){
    if(!markdown.includes('<img src="tg://photo?id='+name+'"/>'))continue;
    const slot=(name.startsWith('meme')?'meme:':'art:')+'prepared:'+name;
    entries.push({slot,jpeg:bytes.toString('base64')});
  }
  return entries;
}

const live=`SELECT a.*,j.gid,j.sent_id AS parent_id,g.dest,g.dest_thread,g.telegram_id,g.forum
    FROM late_art a JOIN jobs j ON j.id=a.job_id JOIN groups g ON g.id=j.gid
    WHERE j.state='sent' AND j.sent_id>0 AND g.member AND g.active
      AND a.expires>$1 AND j.expires>$1`;

async function finish(q,id,status,mid=null){
  await q('UPDATE late_art SET state=$2,sent_id=$3,body=NULL,lease=NULL,lease_end=0 WHERE id=$1',
    [id,status,mid]);
  return {status};
}

export async function claimArt(q,c,t,owner,claimKey){
  // This is reached only after the regular queue has had first choice.
  await q(`DELETE FROM late_art WHERE expires<=$1 OR NOT $2::boolean
    OR (NOT $3::boolean AND slot LIKE 'meme:%')`,[t,illustrationsEnabled(),memesEnabled()]);
  if(!illustrationsEnabled())return {status:'idle'};
  await q(`UPDATE late_art SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'failed' END,
    body=NULL,lease=NULL,lease_end=0 WHERE lease_end<=$1
      AND (state='sending' OR (state='running' AND attempts>=$2))`,[t,MAX_TRIES]);
  const [a]=await q(live+` AND ((a.state IN ('queued','running') AND a.lease_end<=$1)
    OR (a.state='running' AND a.lease=$2))
    ORDER BY (a.lease=$2) DESC NULLS LAST,a.lease_end,a.expires,a.slot LIMIT 1`,[t,claimKey]);
  if(!a)return {status:'idle'};
  let art;
  try{art=c.read(scope(a,owner),a.body);}
  catch{await finish(q,a.id,'failed');return {status:'idle'};}
  const replay=a.state==='running'&&Number(a.lease_end)>t&&a.lease===claimKey;
  const lease=claimKey&&(replay||a.lease!==claimKey)?claimKey:nonce();
  await q(`UPDATE late_art SET state='running',lease=$2,lease_end=$3,
    attempts=attempts+$4 WHERE id=$1`,[a.id,lease,t+LEASE,replay?0:1]);
  return {status:'art',id:a.id,lease,art,expires:Number(a.expires)};
}

async function defer(q,a,t,retryAfter,body=a.body){
  const delay=Number.isSafeInteger(retryAfter)&&retryAfter>0?retryAfter:(a.attempts===1?600:3600);
  if(a.attempts>=MAX_TRIES||t+delay>=Number(a.expires))return finish(q,a.id,'failed');
  await q("UPDATE late_art SET state='queued',lease=NULL,lease_end=$2,body=$3 WHERE id=$1",
    [a.id,t+delay,body]);
  return {status:'queued'};
}

export async function artAction(input,{db,c,t,owner,send}){
  const params=[t,String(input.id||''),String(input.lease||'')];
  const locked=live+' AND a.id=$2 AND a.lease=$3 AND a.lease_end>$1';
  const result=await db(async q=>{
    const [a]=await q(locked+" AND a.state='running'",params);
    if(!a)return stale;
    if(!enabled(a.slot))return finish(q,a.id,'failed');
    if(await readHold(q,t))return stale;
    try{c.read(scope(a,owner),a.body);}
    catch{return finish(q,a.id,'failed');}
    if(input.op==='art_heartbeat'){
      await q('UPDATE late_art SET lease_end=$2 WHERE id=$1',[a.id,t+LEASE]);
      return {status:'ok'};
    }
    if(input.op==='art_defer')return defer(q,a,t,input.retry_after);
    if(input.op!=='art_finish')return stale;
    const jpeg=jpegBytes(input.jpeg);
    if(!jpeg)return defer(q,a,t);
    // Commit the marker before making the external request. If the process
    // crashes afterwards the outcome is uncertain, never safe to auto-repost.
    await q("UPDATE late_art SET state='sending',lease_end=$2 WHERE id=$1",[a.id,t+90]);
    return {status:'send',jpeg};
  });
  if(result.status!=='send')return result;
  return db(async q=>{
    const [a]=await q(locked+" AND a.state='sending'",params);
    if(!a)return stale;
    if(!enabled(a.slot))return finish(q,a.id,'failed');
    if(await readHold(q,t))return defer(q,a,t,60);
    const form=new FormData();
    form.set('chat_id',String(a.dest==='owner'?owner:a.telegram_id||a.gid));
    if(a.dest==='group'&&a.forum&&a.dest_thread)form.set('message_thread_id',String(a.dest_thread));
    form.set('reply_parameters',JSON.stringify({message_id:a.parent_id,allow_sending_without_reply:false}));
    form.set('photo',new Blob([result.jpeg],{type:'image/jpeg'}),'illustration.jpg');
    let mid;
    try{mid=(await send('sendPhoto',form,21000))?.message_id;}
    catch(e){
      if(e.code===429){
        const body=c.seal(scope(a,owner),{slot:a.slot,jpeg:input.jpeg});
        return defer(q,a,t,Number(e.retry),body);
      }
      if(e.code===400||e.code===403)return finish(q,a.id,'failed');
      return finish(q,a.id,'unknown');
    }
    if(!Number.isSafeInteger(mid)||mid<=0)return finish(q,a.id,'unknown');
    return finish(q,a.id,'sent',mid);
  });
}
