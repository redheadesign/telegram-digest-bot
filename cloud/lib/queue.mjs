import {DAY,nextBoundary,nonce,hash,telegramImage} from './base.mjs';
import {render,memeCaption,memeSection} from './digest-format.mjs';
import {locale} from './i18n.mjs';
import {sourceScope,migrateGroup} from './forum.mjs';
import {readHold,holdQueue,reserveAttempt,refundAttempt,attemptNumber,MAX_ATTEMPTS,backoff,allowDeliveryReplay,
  prepareNotice,dispatchNotices} from './guard.mjs';
import {artAction,claimArt,illustrationsEnabled,jpegBytes,memesEnabled,
  pendingArt,illustratedForm} from './late-art.mjs';
export {render};
export const MIN_MESSAGES=51;

export async function availableMessages(q,gid,a,b,t) {
  const [row]=await q(`SELECT count(*)::int AS count FROM (
    SELECT 1 FROM messages m JOIN authors au ON au.gid=m.gid AND au.uid=m.uid
    WHERE m.gid=$1 AND m.ts>=$2 AND m.ts<$3 AND m.expires>$4 LIMIT $5
  ) eligible`,[gid,a,b,t,MIN_MESSAGES]);
  return row.count;
}

export async function materialize(q,t,only=null) {
  const gs=await q('SELECT * FROM groups WHERE active AND selected AND member AND next_at<=$1 AND ($2::text IS NULL OR id=$2)',[t,only]);
  for(const g of gs){
    const [pending]=await q("SELECT id,b,state,lease_end FROM jobs WHERE gid=$1 AND NOT manual AND state IN ('queued','running','sending') ORDER BY b,id LIMIT 1",[g.id]);
    if(pending&&(pending.state==='sending'||(pending.state==='running'&&Number(pending.lease_end)>t)||
      Number(pending.b)!==Number(g.cursor_at)))continue;
    let a=Number(g.cursor_at), b=Number(g.next_at);
    if(b<t-8*DAY){ // Collapse periods outside the retention window.
      const skip=nextBoundary(t-9*DAY,g.clock,g.zone);
      if(skip>b){
        if(!pending){
          await q("INSERT INTO jobs(id,gid,a,b,state,note,expires) VALUES($1,$2,$3,$4,'expired','Обработчик был офлайн',$5) ON CONFLICT DO NOTHING",[nonce(),g.id,a,skip,t+7*DAY]);
          a=skip;
        }
        b=nextBoundary(skip,g.clock,g.zone);
      }
    }
    let end=b;
    while(b<=t){
      end=b;
      b=nextBoundary(end,g.clock,g.zone);
    }
    if(pending){
      // Reclaimable work can grow. Previous model results belong to the old window.
      const extended=await q(`UPDATE jobs SET b=$2,expires=$3,snapshot=NULL,parts=NULL,parts_exp=0,count=0
        WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM jobs other WHERE other.gid=jobs.gid AND other.a=jobs.a AND other.b=$2)
        RETURNING id`,[pending.id,end,t+7*DAY]);
      if(!extended.length)continue;
      a=end;
    }else if(await availableMessages(q,g.id,a,end,t)>=MIN_MESSAGES){
      await q('INSERT INTO jobs(id,gid,a,b,expires) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[nonce(),g.id,a,end,t+7*DAY]);
      a=end;
    }
    await q('UPDATE groups SET cursor_at=$2,next_at=$3 WHERE id=$1',[g.id,a,b]);
  }
}
async function snapshot(q,j,t,c) {
  const rows=await q(`SELECT m.mid,m.ts,m.seq,m.body,m.expires,m.uid FROM messages m
    JOIN authors a ON a.gid=m.gid AND a.uid=m.uid WHERE m.gid=$1 AND m.ts>=$2 AND m.ts<$3 AND m.expires>$4
    ORDER BY ts,mid`,[j.gid,j.a,j.b,t]);
  const actors=new Map(),available=new Set(rows.map(r=>r.mid));
  return {finger:hash(rows.map(r=>r.mid+'/'+r.seq).join(',')),
    expires:rows.reduce((end,r)=>Math.min(end,Number(r.expires)),Number.MAX_SAFE_INTEGER),
    messages:rows.map(r=>{
      const row={id:r.mid,ts:Number(r.ts),...(r.mid<0&&{legacy:true})};
      const body=c.read(sourceScope(j,r.mid),r.body),reply=r.mid<0?-body.reply:body.reply;
      if(!actors.has(r.uid))actors.set(r.uid,actors.size+1);
      return {...row,name:body.name,text:body.text,actor:actors.get(r.uid),
        ...(available.has(reply)&&{reply}),...(body.thread&&{thread:body.thread}),
        ...(body.media&&{media:body.media.kind,preview:!!body.media.file,version:Number(r.seq),...(body.media.emoji&&{emoji:body.media.emoji})})};
    })};
}
function packet(s,parts,start=0){
  const rows=[...s.messages,...parts],messages=[],kept=[];
  let i=start,size=0;
  for(;i<rows.length;i++){
    const bytes=Buffer.byteLength(JSON.stringify(rows[i]))+1;
    if(size+bytes>768*1024 && i>start)break;
    (i<s.messages.length?messages:kept).push(rows[i]);size+=bytes;
  }
  return {messages,parts:kept,next:i<rows.length?i:null};
}

function artwork(value){
  const photos=new Map(),files=new Map();
  if(!Array.isArray(value)||value.length>3)return {photos,files};
  for(const item of value){
    if(typeof item?.topic!=='string'||item.topic.length>60||photos.has(item.topic))continue;
    const bytes=jpegBytes(item.jpeg);
    if(!bytes)continue;
    const id='illustration'+(files.size+1);
    photos.set(item.topic,id);files.set(id,bytes);
  }
  return {photos,files};
}

function memeSlides(value,messages,gid,files){
  if(!Array.isArray(value)||value.length>3)return [];
  const sources=new Map(messages.map(m=>[m.id,m])),ids=new Set(),captions=new Set(),slides=[];
  for(const [slot,entry] of value.entries()){
    const source=sources.get(entry?.sourceId);
    if(!source||source.prior||ids.has(source.id)||(!source.text&&!source.media))continue;
    const line=memeCaption(entry.caption,source,gid);
    if(!line)continue;
    const captionKey=entry.caption.normalize('NFC').trim().replace(/\s+/gu,' ').toLocaleLowerCase(locale);
    if(captions.has(captionKey))continue;
    ids.add(source.id);captions.add(captionKey);
    const bytes=illustrationsEnabled()?jpegBytes(entry.jpeg):null;
    const photo=bytes?'meme'+(slides.length+1):null;
    if(photo)files.set(photo,bytes);
    slides.push({line,photo,slot});
  }
  return slides;
}

// Keep only a fixed failure category. Never record URLs, response bodies,
// exception messages, user identifiers, job identifiers or chat contents.
export function deliveryProblem(error) {
  if ([400,401,403,404,409,413,429].includes(error?.code))return 'http_'+error.code;
  if (Number.isInteger(error?.code)&&error.code>=500&&error.code<600)return 'upstream_5xx';
  if (Number.isInteger(error?.httpStatus)&&error.httpStatus>=500&&error.httpStatus<600)return 'gateway_5xx';
  if (['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code))return 'connect';
  if (error?.name==='TimeoutError'||error?.name==='AbortError')return 'timeout';
  if (error instanceof SyntaxError)return 'invalid_response';
  if (error instanceof TypeError)return 'transport';
  return 'unconfirmed';
}

export async function workerAction(input,{db,c,t,owner,send,fetchImage=telegramImage,log=()=>{}}) {
  if(['art_heartbeat','art_finish','art_defer'].includes(input.op)){
    return artAction(input,{db,c,t,owner,send,log});
  }
  const notices=[];
  async function fail(q,j,problem,note,hold=null){
    await q("UPDATE jobs SET state='failed',note=$2,lease=NULL,lease_end=0,parts=NULL WHERE id=$1",[j.id,note]);
    await prepareNotice(q,notices,t,j,problem,hold);
    return {status:'failed',...hold};
  }
  async function refreshSnapshot(q,j,status){
    if(await attemptNumber(q,j.id)>=MAX_ATTEMPTS)return fail(q,j,'changed','Изменились сообщения. Попытки исчерпаны');
    await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=0,parts=NULL WHERE id=$1",[j.id]);
    return {status};
  }
  const result=await db(async q=>{
    if(input.op==='probe')return {status:'ready'};
    if(input.op==='prune_delivered'){
      const [counts]=await q(`WITH old_facts AS (DELETE FROM published_facts RETURNING 1),
        old_messages AS (DELETE FROM messages m WHERE EXISTS (
          SELECT 1 FROM jobs j WHERE j.gid=m.gid AND j.state='sent' AND j.sent_id IS NOT NULL AND m.ts>=j.a AND m.ts<j.b
        ) RETURNING 1)
        SELECT (SELECT count(*) FROM old_facts)::int AS archived_points,
          (SELECT count(*) FROM old_messages)::int AS delivered_messages`);
      return {status:'pruned',...counts};
    }
    if(input.op==='outcome'){
      const [job]=await q(`SELECT j.state,CASE WHEN g.active AND g.member AND g.selected
        AND j.state IN ('queued','running','sending') AND j.expires>$2 AND j.parts_exp>$2
        THEN j.snapshot END AS snapshot FROM jobs j JOIN groups g ON g.id=j.gid
        WHERE j.id=$1`,[String(input.id||''),t]);
      return {status:job?.state||'stale',snapshot:job?.snapshot??null};
    }
    if(input.op==='status'){
      const [pc]=await q('SELECT seen_at FROM digest_lock WHERE id=1');
      const statusFields=`state,count AS input_count,elapsed,b AS window_end,lease_end,first_at,
        (sent_id IS NOT NULL) AS delivered,(parts IS NOT NULL) AS has_checkpoint,
        CASE WHEN note='Недостаточно RAM' THEN 'memory' WHEN note='Облачная модель недоступна' THEN 'engine'
             WHEN note='Пауза обработчика' THEN 'pause' WHEN note='Лимит Telegram' THEN 'rate_limit'
             WHEN note='Истекло время ответа облачной модели' THEN 'inference_timeout'
             WHEN note='Ошибка обработки облачной моделью' THEN 'engine_error'
             WHEN note='Ошибка обмена с сервером' THEN 'service'
             WHEN note IN ('Облачная модель: повтор через сутки','Повтор обработки модели') THEN 'codex'
             WHEN note='Повтор доставки' THEN 'delivery_retry' WHEN note='Лимит модели' THEN 'quota'
             WHEN note='Пауза очереди' THEN 'pause'
             WHEN state='failed' AND note<>'Проверьте права отправки' THEN 'attempts_exhausted'
             WHEN note='Проверьте права отправки' THEN 'delivery_rejected' END AS wait_reason`;
      const [manual]=await q('SELECT '+statusFields+' FROM jobs WHERE manual ORDER BY b DESC LIMIT 1');
      const scheduled=await q('SELECT '+statusFields+' FROM jobs WHERE NOT manual ORDER BY b DESC LIMIT 8');
      const groups=await q(`SELECT g.active,g.member,g.clock,g.zone,g.next_at,g.dest,g.illustration_style,
        (coalesce(g.telegram_id,g.id)::bigint BETWEEN -1997852516352 AND -1000000000001) AS source_links,
        g.forum,g.dest_thread,(g.telegram_id IS NOT NULL) AS migrated,
        (SELECT count(*) FROM messages WHERE gid=g.id AND expires>$1) AS buffered,
        (SELECT count(*) FROM messages m JOIN authors au ON au.gid=m.gid AND au.uid=m.uid
         WHERE m.gid=g.id AND m.ts>=g.cursor_at AND m.ts<g.next_at AND m.expires>$1) AS eligible,
        (SELECT count(*) FROM published_facts WHERE gid=g.id AND expires>$1) AS retained_facts,
        (SELECT count(*) FROM jobs WHERE gid=g.id AND state IN ('queued','running','sending')) AS pending,
        last_job.state AS last_scheduled_state,last_job.b AS last_scheduled_end,last_job.count AS last_input_count
        FROM groups g LEFT JOIN LATERAL (
          SELECT state,b,count FROM jobs WHERE gid=g.id AND NOT manual ORDER BY b DESC LIMIT 1
        ) last_job ON true WHERE g.selected ORDER BY g.id`,[t]);
      return {status:'ready',worker_seen_at:pc.seen_at,latest_manual:manual||null,recent_scheduled:scheduled,groups,...await readHold(q,t)};
    }
    await q('UPDATE digest_lock SET seen_at=$1 WHERE id=1',[t]);
    if(input.op==='claim'){
      const hold=await readHold(q,t);
      if(hold)return {status:'idle',...hold};
      const [lost]=await q(`SELECT id,gid,b,sent_id,expires FROM jobs WHERE state='sending'
        AND lease_end<$1 AND sent_id IS NULL ORDER BY b,id LIMIT 1`,[t]);
      if(lost){
        log('delivery_expired_sending_marker');
        if(await allowDeliveryReplay(q,lost,t)){
          await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=$2,note='Повтор доставки' WHERE id=$1",[lost.id,t+600]);
          log('delivery_auto_retry');
        }else{
          await q("UPDATE jobs SET state='unknown',lease=NULL,lease_end=0,note='Проверьте историю Telegram' WHERE id=$1",[lost.id]);
          await prepareNotice(q,notices,t,lost,'unknown');
        }
      }
      await materialize(q,t);
      const profile=String(input.profile||'').slice(0,64);
      const claimKey=/^[a-f0-9]{32}$/.test(input.claim_key)?input.claim_key:'';
      for(let i=0;i<30;i++){
        const [j]=await q(`SELECT j.*,g.zone,g.telegram_id,g.illustration_style,g.generation AS group_generation FROM jobs j JOIN groups g ON g.id=j.gid WHERE g.active AND g.member AND g.selected AND j.sent_id IS NULL AND j.expires>$1 AND (
          (j.state='queued' AND (j.lease_end<=$1 OR ($7 AND $5<>'' AND j.profile<>$5 AND j.note IN ('Недостаточно RAM','Облачная модель недоступна','Ошибка обработки облачной моделью','Истекло время ответа облачной модели')) OR ($4 AND (j.note='Недостаточно RAM' OR
            ($5<>'' AND j.profile<>$5 AND j.note IN ('Облачная модель недоступна','Ошибка обработки облачной моделью','Истекло время ответа облачной модели'))))))
          OR (j.state='running' AND (j.lease_end<=$1 OR (j.id=$2 AND j.lease=$3) OR j.lease=$6)))
          ORDER BY (j.lease=$6) DESC NULLS LAST,(j.id=$2 AND j.lease=$3) DESC NULLS LAST,j.manual DESC,j.b,j.id LIMIT 1`,
          [t,String(input.id||''),String(input.lease||''),input.hasMemory===true,profile,claimKey,input.cloudOnly===true]);
        if(!j)return claimArt(q,c,t,owner,claimKey);
        const count=await availableMessages(q,j.gid,j.a,j.b,t);
        if(count<MIN_MESSAGES){
          await q("UPDATE jobs SET state=$2,count=$3,note=$4,parts=NULL,lease=NULL,lease_end=0 WHERE id=$1",
            [j.id,Number(j.b)<=t-8*DAY?'expired':'empty',count,'Меньше '+MIN_MESSAGES+' сообщений']);
          if(!j.manual&&count>0)await q('UPDATE groups SET cursor_at=$2 WHERE id=$1 AND cursor_at=$3',[j.gid,j.a,j.b]);
          await materialize(q,t,j.gid);
          continue;
        }
        // A replay of a still-live claim is idempotent. A crash or handover
        // that creates another lease consumes a new attempt, even after reboot.
        const replay=j.state==='running'&&Number(j.lease_end)>t&&claimKey&&j.lease===claimKey;
        if(!replay&&!await reserveAttempt(q,j.id,t)){
          await fail(q,j,'lost','Обработчик не ответил. Попытки исчерпаны');
          return {status:'idle'};
        }
        const s=await snapshot(q,j,t,c);
        const lease=claimKey&&(replay||claimKey!==j.lease)?claimKey:nonce();
        const parts=j.profile===profile && j.snapshot===s.finger && j.parts && Number(j.parts_exp)>t ? c.read('job:'+j.id,j.parts):[];
        const started=j.state==='running'&&j.lease===lease?j.first_at:t;
        await q("UPDATE jobs SET state='running',note='',snapshot=$2,lease=$3,lease_end=$4,first_at=$5,count=$6,parts=$7,parts_exp=$8,profile=$9 WHERE id=$1",[j.id,s.finger,lease,t+180,started,s.messages.length,parts.length?j.parts:null,s.expires,profile]);
        return {status:'job',id:j.id,lease,group_generation:j.group_generation,snapshot:s.finger,expires:s.expires,illustrations:illustrationsEnabled(),
          illustration_style:j.illustration_style,meme_gallery:memesEnabled(),...(input.paged===true?packet(s,parts):{messages:s.messages,parts})};
      }
      return {status:'idle'};
    }
    const [j]=await q("SELECT j.*,g.zone,g.dest,g.dest_thread,g.history_from,g.telegram_id FROM jobs j JOIN groups g ON g.id=j.gid WHERE j.id=$1 AND j.lease=$2 AND j.state='running' AND g.active AND g.member AND g.selected AND j.sent_id IS NULL AND j.expires>$3 AND j.lease_end>$3",[String(input.id||''),String(input.lease||''),t]);
    if(!j)return {status:'stale'};
    if(input.op==='image'){
      if(!Number.isSafeInteger(input.mid)||!Number.isSafeInteger(input.version))return {status:'invalid'};
      const [r]=await q(`SELECT m.body FROM messages m JOIN authors a ON a.gid=m.gid AND a.uid=m.uid
        WHERE m.gid=$1 AND m.mid=$2 AND m.seq=$3 AND m.ts>=$4 AND m.ts<$5 AND m.expires>$6`,[j.gid,input.mid,input.version,j.a,j.b,t]);
      if(!r)return {status:'stale'};
      const file=c.read(sourceScope(j,input.mid),r.body).media?.file;
      return file?{status:'fetch',file}:{status:'unavailable'};
    }
    if(input.op==='page'){
      const s=await snapshot(q,j,t,c),parts=j.parts?c.read('job:'+j.id,j.parts):[];
      if(s.finger!==j.snapshot||!Number.isSafeInteger(input.offset)||input.offset<1||input.offset>=s.messages.length+parts.length)return {status:'stale'};
      return {status:'page',...packet(s,parts,input.offset)};
    }
    if(input.op==='pause'){
      await refundAttempt(q,j.id);
      await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=0,note='Пауза обработчика' WHERE id=$1",[j.id]);return {status:'queued'};
    }
    if(input.op==='heartbeat'){
      await q('UPDATE jobs SET lease_end=$2 WHERE id=$1',[j.id,t+180]);return {status:'ok'};
    }
    if(input.op==='defer'){
      const reasons={memory:'Недостаточно RAM',model:'Облачная модель недоступна',inference_timeout:'Истекло время ответа облачной модели',
        engine_error:'Ошибка обработки облачной моделью',service:'Ошибка обмена с сервером',codex:'Повтор обработки модели',quota:'Лимит модели'};
      const reason=typeof input.reason==='string'&&Object.hasOwn(reasons,input.reason)?input.reason:'engine_error';
      const count=await attemptNumber(q,j.id);
      const quota=reason==='quota';
      const terminal=count>=MAX_ATTEMPTS;
      const wait=quota?Math.min(21600,3600*2**Math.max(0,count-1)):backoff(count);
      const note=reasons[reason];
      // Requeue before pausing other work so this job's failed attempt stays
      // charged. A second worker cannot retry before the delay expires.
      await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=$2,note=$3 WHERE id=$1",[j.id,t+wait,note]);
      const hold=quota?await holdQueue(q,t,reason,wait):null;
      if(terminal)return fail(q,j,reason,note+'. Попытки исчерпаны',hold);
      if(hold)await prepareNotice(q,notices,t,j,reason,hold,false);
      return {status:'queued',...hold};
    }
    if(input.op==='checkpoint'){
      if(!Number.isInteger(input.index)||input.index<0||!Array.isArray(input.items)||input.items.length>12||JSON.stringify(input.items).length>16000||Number(j.parts_exp)<=t)return {status:'stale'};
      const parts=j.parts?c.read('job:'+j.id,j.parts):[];
      if(input.index>parts.length || input.index>=8192)return {status:'stale'};
      if(input.index===parts.length)parts.push(input.items);
      await q('UPDATE jobs SET parts=$2,lease_end=$3 WHERE id=$1',[j.id,c.seal('job:'+j.id,parts),t+180]);
      return {status:'ok'};
    }
    if(input.op!=='finish')return {status:'invalid'};
    const s=await snapshot(q,j,t,c);
    if(s.finger!==j.snapshot || Number(j.parts_exp)<=t)return refreshSnapshot(q,j,'stale');
    if(s.messages.length<MIN_MESSAGES)return refreshSnapshot(q,j,'queued');
    const cap=await q('SELECT 1 FROM caps WHERE gid=$1 AND day BETWEEN $2 AND $3 AND limited LIMIT 1',[j.gid,Math.floor(j.a/DAY),Math.floor((j.b-1)/DAY)]);
    const covered=await q("SELECT 1 FROM jobs WHERE gid=$1 AND state='sent' AND a<$3 AND b>$2 LIMIT 1",[j.gid,j.a,j.b]);
    const quiet=input.quiet===true&&Array.isArray(input.items)&&!input.items.length;
    const {photos,files}=artwork(illustrationsEnabled()?input.illustrations:[]);
    const gid=j.telegram_id||j.gid;
    const slides=memeSlides(memesEnabled()?input.memes:[],s.messages,gid,files);
    const richTail=memeSection(slides,true);
    const plainTail=memeSection(slides,false);
    // Reserve space for the HTML heading and late photos, including slideshow tags.
    const extra=input.pending_art?.length?512:files.size?16:0;
    const reserve=(slides.length?Math.max(Buffer.byteLength(richTail),Buffer.byteLength(plainTail))+2:0)+extra;
    const body=quiet?'':render(input.items,s.messages,gid,Number(j.a),Number(j.b),j.zone,
      Number(j.a)<Math.max(t-8*DAY,Number(j.history_from))||cap.length||covered.length,[],photos,reserve);
    if(!body&&!slides.length){
      await q("UPDATE jobs SET state='empty',parts=NULL,lease=NULL,lease_end=0 WHERE id=$1",[j.id]);
      return {status:'empty'};
    }
    const expires=Math.min(Number(j.parts_exp),s.expires);
    await q("UPDATE jobs SET state='sending',parts=NULL,lease_end=$2,elapsed=$3,parts_exp=$4 WHERE id=$1",
      [j.id,t+90,Math.max(0,t-Number(j.first_at)),expires]);
    const plainBody=body.replace(/^<img src="tg:\/\/photo\?id=illustration[1-3]"\/>\n\n/gm,'');
    const markdown=body?[body,richTail].filter(Boolean).join('\n\n'):memeSection(slides,true,true);
    const plain=body?[plainBody,plainTail].filter(Boolean).join('\n\n'):memeSection(slides,false,true);
    return {status:'send',id:j.id,lease:j.lease,gid:j.gid,a:j.a,b:j.b,markdown,plain,files,slides,body};
  });
  if(notices.length)await dispatchNotices(notices,owner,send);
  if(result.status==='fetch')return fetchImage(result.file);
  if(result.status!=='send')return result;
  // The durable sending marker precedes the external side effect. A lost acknowledgement is never retried blindly.
  const delivered=await db(async q=>{
    const [job]=await q("SELECT j.*,g.telegram_id,g.forum,g.dest,g.dest_thread FROM jobs j JOIN groups g ON g.id=j.gid WHERE j.id=$1 AND j.lease=$2 AND j.state='sending' AND j.sent_id IS NULL AND g.active AND g.member AND g.selected",[result.id,result.lease]);
    if(!job)return {status:'stale'};
    if(await readHold(q,t)){
      // We still own the pre-send marker and have not called Telegram yet.
      await refundAttempt(q,job.id);
      await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=0,note='Пауза очереди' WHERE id=$1",[job.id]);
      return {status:'stale'};
    }
    if((await snapshot(q,job,t,c)).finger!==job.snapshot)return refreshSnapshot(q,job,'stale');
    let state='sent',note='',retry=0,mid=null,plainFallback=false,message;
    const route=job.dest==='owner'?{chat_id:owner}:{chat_id:job.telegram_id||job.gid,
      ...(job.forum&&job.dest_thread&&{message_thread_id:job.dest_thread})};
    const text=()=>send('sendRichMessage',{...route,rich_message:{markdown:result.plain,skip_entity_detection:true}});
    try{
      const form=illustratedForm(route,result.markdown,result.files);
      if(form){
        try{message=await send('sendRichMessage',form,21000);}
        catch(e){
          if(e.migrate||![400,403].includes(e.code))throw e;
          log('delivery_plain_fallback_'+deliveryProblem(e));
          plainFallback=true;
          message=await text();
        }
      }else message=await text();
      mid=message?.message_id;
      if(!Number.isSafeInteger(mid)||mid<=0){
        log('delivery_missing_message_id');
        mid=null;state='unknown';note='Проверьте историю Telegram';
      }
    }
    catch(e){
      log('delivery_'+deliveryProblem(e));
      if(e.migrate&&job.dest==='group'&&await migrateGroup(q,job.gid,e.migrate)){
        state='queued';retry=t;note='Группа преобразована';
      }else if(e.code===429){state='queued';retry=t+Math.max(1,Number(e.retry)||30);note='Лимит Telegram';}
      else if(e.code===403||e.code===400){state='failed';note='Проверьте права отправки';}
      else if(['connect','upstream_5xx'].includes(deliveryProblem(e))){
        state='queued';retry=t+backoff(await attemptNumber(q,job.id));note='Повтор доставки';
      }else {state='unknown';note='Проверьте историю Telegram';}
    }
    if(state==='unknown'&&await allowDeliveryReplay(q,job,t)){
      state='queued';retry=t+600;note='Повтор доставки';
    }
    if(state==='queued'&&await attemptNumber(q,job.id)>=MAX_ATTEMPTS){
      return fail(q,job,note==='Лимит Telegram'?'throttled':'service',note+'. Попытки исчерпаны');
    }
    if(state==='queued')log('delivery_auto_retry');
    if(state==='sent'){
      // Formatting a delayed edit must never turn a confirmed post into
      // an interrupted send and cause a second publication.
      let art=null;
      try{
        art=pendingArt(c,{...job,sent_id:mid},owner,t,input.pending_art,
          plainFallback?result.files:null,result.markdown,{body:result.body,slides:result.slides,files:result.files,message});
      }catch{log('art_template_failed');}
      if(art)await q(`INSERT INTO late_art(id,job_id,slot,body,lease_end,expires)
        VALUES($1,$2,'edit:v2',$3,$4,$5) ON CONFLICT(job_id,slot) DO NOTHING`,
        [nonce(),job.id,art.body,art.next,art.expires]);
    }
    await q('UPDATE jobs SET state=$3,lease=NULL,sent_id=$4,note=$5,lease_end=$6 WHERE id=$1 AND lease=$2',[result.id,result.lease,state,mid,note,retry]);
    if(state==='failed'||state==='unknown')await prepareNotice(q,notices,t,job,state==='failed'?'rejected':'unknown');
    if(state==='sent'){
      await q('DELETE FROM messages WHERE gid=$1 AND ts>=$2 AND ts<$3',[result.gid,result.a,result.b]);
      await q("UPDATE jobs SET parts=NULL,snapshot=NULL,lease=NULL,lease_end=0,state='queued' WHERE gid=$1 AND a<$3 AND b>$2 AND state IN ('running','queued') AND (parts IS NOT NULL OR state='running')",[result.gid,result.a,result.b]);
    }
    return {status:state};
  });
  if(notices.length)await dispatchNotices(notices,owner,send);
  return delivered;
}
