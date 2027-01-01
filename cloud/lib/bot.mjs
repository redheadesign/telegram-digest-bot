import {ui, jobNote, localTime} from './i18n.mjs';
import { DAY, keyboard, nextBoundary, nonce, hash } from './base.mjs';
import {availableMessages,materialize,MIN_MESSAGES} from './queue.mjs';
import {remember,peopleMenu,isPresent} from './participants.mjs';
import {migrateGroup,observeTopic,topicMenu,targetName,parseThread} from './forum.mjs';
import {readHold,holdQueue,resumeQueue,resetAttempts,moscow,later,resume} from './guard.mjs';
import {illustrationsEnabled} from './late-art.mjs';

const say=(text,markup)=>({text, ...(markup && {reply_markup:markup})});
function holdText(hold){
  if(!hold)return '';
  const why=hold.defer_reason==='manual'?'':hold.defer_reason==='quota'?ui.modelQuota:ui.modelError;
  return '\n'+why+ui.deferred+moscow(hold.defer_until)+ui.collectContinues;
}
const pauseButtons=hold=>hold?[[resume(hold)],[later]]:[[later]];
const groupTypes=new Set(['group','supergroup']);
const illustrationStyles={gazette:ui.gazette,red_ink:ui.vampires};
const isUser=id=>/^[1-9]\d{0,15}$/.test(String(id));
function imagePreview(m){
  const kind=m.photo?'photo':m.sticker?'sticker':m.document?.mime_type?.startsWith('image/')?'image':null;
  if(!kind)return;
  const choices=m.photo||[!m.sticker?.is_animated&&!m.sticker?.is_video?m.sticker:null,m.sticker?.thumbnail,m.document?.thumbnail];
  const file=choices.filter(f=>f&&typeof f.file_id==='string'&&f.file_id.length<=512&&
    f.width>0&&f.height>0&&Math.max(f.width,f.height)<=1280&&(f.file_size||0)<=800000)
    .sort((a,b)=>b.width*b.height-a.width*a.height)[0];
  const emoji=m.sticker?.emoji?.slice(0,16);
  if(file||emoji)return {kind,...(file&&{file:file.file_id}),...(emoji&&{emoji})};
}
async function resetWork(q,id) {
  await q("UPDATE jobs SET state='cancelled',parts=NULL,lease=NULL WHERE gid=$1 AND state IN ('queued','running')",[id]);
}
async function forgetAuthor(q,id,uid){
  await q('INSERT INTO author_exclusions(gid,uid) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,uid]);
  await q('DELETE FROM authors WHERE gid=$1 AND uid=$2',[id,uid]);
  await q('DELETE FROM messages WHERE gid=$1 AND uid=$2',[id,uid]);
  await q('DELETE FROM published_facts WHERE gid=$1 AND body LIKE $2',[id,hash(id+':'+uid)+'.%']);
  await q("UPDATE jobs SET parts=NULL,snapshot=NULL,lease=NULL,lease_end=0,state='queued' WHERE gid=$1 AND state IN ('running','queued')",[id]);
}
async function restoreAuthor(q,id,uid,t){
  await q('DELETE FROM author_exclusions WHERE gid=$1 AND uid=$2',[id,uid]);
  await q('INSERT INTO authors(gid,uid,since_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[id,uid,t]);
}
async function card(q,g,c) {
  const retry=g.active && (await q("SELECT id FROM jobs WHERE gid=$1 AND state IN ('unknown','failed') ORDER BY b DESC LIMIT 1",[g.id])).length;
  const action=(label,cmd)=>[label,cmd+':'+g.id+':'+g.generation];
  return say(c.read('group:'+g.id,g.title)+'\n'+(g.active?ui.collecting:ui.stopped)+' · '+g.clock+' · '+g.zone+ui.delivery+await targetName(q,g,c)+ui.botMembership+(g.member?ui.confirmed:ui.pending),keyboard([
    [action(ui.time,'time'),action(ui.destination,'dest')],
    [action(ui.people,'allow'),action(ui.forget,'forget')],
    ...(illustrationsEnabled()?[[action(ui.styles+illustrationStyles[g.illustration_style],'styles')]]:[]),
    [action(ui.createDigest,'ondemand')],
    [[ui.pauseAll,later[1]],[ui.menu,'home']],
    [action(g.active?ui.stop:ui.start,g.active?'stop':'start')],
    ...(retry?[[action(ui.retry,'retry')]]:[]),
    [action(ui.disconnect,'remove'),[ui.list,'list']]
  ]));
}
async function dialog(q,v,t) {
  await q('INSERT INTO dialog(id,value,expires) VALUES(1,$1,$2) ON CONFLICT(id) DO UPDATE SET value=excluded.value,expires=excluded.expires',[JSON.stringify(v),t+600]);
}
async function readDialog(q,t) {
  const [d]=await q('SELECT value FROM dialog WHERE id=1 AND expires>$1',[t]);
  return d && JSON.parse(d.value);
}
async function bump(q,id) {await q('UPDATE groups SET generation=generation+1 WHERE id=$1',[id]);}

export async function handleUpdate(q,u,{owner,c,t,directory}) {
  const cb=u.callback_query, m=u.message||u.edited_message, change=u.my_chat_member;
  if(Number.isSafeInteger(u.update_id)&&u.message&&!m.forward_origin){
    if(m.chat?.type==='group'&&m.migrate_to_chat_id){await migrateGroup(q,m.chat.id,m.migrate_to_chat_id);return;}
    if(m.chat?.type==='supergroup'&&m.migrate_from_chat_id){
      if(await migrateGroup(q,m.migrate_from_chat_id,m.chat.id))await observeTopic(q,String(m.migrate_from_chat_id),m,c);
      return;
    }
    if(groupTypes.has(m.chat?.type)&&typeof m.new_chat_title==='string'){
      const actual=String(m.chat.id);
      const changed=await q('UPDATE groups SET checked_at=0 WHERE coalesce(telegram_id,id)=$1 AND selected AND member RETURNING id',[actual]);
      if(changed.length)return {refreshChat:actual};
      return;
    }
    if(m.chat?.is_forum){
      const [g]=await q('SELECT id FROM groups WHERE coalesce(telegram_id,id)=$1 AND selected AND member',[String(m.chat.id)]);
      if(g)await observeTopic(q,g.id,m,c);
    }
  }
  const adminMessage=m && !u.edited_message && m.chat?.type==='private' && String(m.from?.id)===owner && String(m.chat.id)===owner;
  const adminButton=cb && String(cb.from?.id)===owner && cb.message?.chat?.type==='private' && String(cb.message.chat.id)===owner;
  const groupMessage=m && groupTypes.has(m.chat?.type) && !m.from?.is_bot && !m.sender_chat && !m.forward_origin && !m.is_automatic_forward;
  if(!adminMessage && !adminButton && !change && !groupMessage)return;
  if(!Number.isSafeInteger(u.update_id))return;
  const seen=async()=>!(await q('INSERT INTO receipts(id,expires) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id',[String(u.update_id),t+2*DAY])).length;
  if(change) {
    if(!groupTypes.has(change.chat?.type))return;
    const actual=String(change.chat.id),member=isPresent(change.new_chat_member);
    const [g]=await q('SELECT id,member FROM groups WHERE coalesce(telegram_id,id)=$1',[actual]);
    const id=g?.id||actual;
    if(!g?.member && member && String(change.from?.id)!==owner)return {leaveGroup:id};
    if(!g && !member)return;
    if(await seen())return;
    if(!member) {await q('DELETE FROM groups WHERE id=$1',[id]);return;}
    await q('INSERT INTO groups(id,title,member) VALUES($1,$2,true) ON CONFLICT(id) DO UPDATE SET member=true,title=excluded.title',[id,c.seal('group:'+id,change.chat.title||ui.group)]);
    return;
  }
  if(!adminMessage && !adminButton) {
    if(!groupMessage || !isUser(m.from?.id) || !Number.isSafeInteger(m.message_id) || !Number.isSafeInteger(m.date))return;
    const actual=String(m.chat.id),uid=String(m.from.id),ts=m.date,mid=m.message_id;
    const [g]=await q('SELECT g.id,g.active,g.history_from,a.since_at FROM groups g LEFT JOIN authors a ON a.gid=g.id AND a.uid=$2 WHERE coalesce(g.telegram_id,g.id)=$1 AND g.selected AND g.member AND NOT EXISTS(SELECT 1 FROM author_exclusions x WHERE x.gid=g.id AND x.uid=$2)',[actual,uid]);
    if(!g || ts+8*DAY<=t || ts>t+60)return;
    const gid=g.id;
    await remember(q,gid,[m.from,...(m.new_chat_members||[])],c,t);
    if(!g.active||Number(g.history_from)>ts)return;
    // Delayed updates for delivered periods must not restore source text or media.
    if((await q("SELECT 1 FROM jobs WHERE gid=$1 AND a<=$2 AND b>$2 AND state='sent' LIMIT 1",[gid,ts])).length)return;
    const text=(m.text||m.caption||'').slice(0,4096);
    const media=imagePreview(m);
    if((!text&&!media)||text.startsWith('/'))return;
    const body={text,name:([m.from.first_name,m.from.last_name].filter(Boolean).join(' ')||ui.member).slice(0,80)};
    if(media)body.media=media;
    if(m.is_topic_message&&Number.isSafeInteger(m.message_thread_id)&&m.message_thread_id>1)body.thread=m.message_thread_id;
    if(m.reply_to_message?.chat?.id===m.chat.id&&Number.isSafeInteger(m.reply_to_message.message_id))
      body.reply=m.reply_to_message.message_id;
    if(g.since_at==null){
      if(u.edited_message)return;
      await q('INSERT INTO authors(gid,uid,since_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[gid,uid,g.history_from]);
    }else if(Number(g.since_at)>ts)return;
    if(await seen())return;
    const day=Math.floor(ts/DAY);
    const bytes=Buffer.byteLength(JSON.stringify(body));
    const authorCap=await q('INSERT INTO author_caps(gid,uid,day,n,bytes) VALUES($1,$2,$3,1,$4) ON CONFLICT(gid,uid,day) DO UPDATE SET n=author_caps.n+1,bytes=author_caps.bytes+excluded.bytes WHERE author_caps.n<400 AND author_caps.bytes+excluded.bytes<=196608 RETURNING n',[gid,uid,day,bytes]);
    const cap=authorCap.length ? await q('INSERT INTO caps(gid,day,n,bytes) VALUES($1,$2,1,$3) ON CONFLICT(gid,day) DO UPDATE SET n=caps.n+1,bytes=caps.bytes+excluded.bytes WHERE caps.n<2000 AND caps.bytes+excluded.bytes<=786432 RETURNING n',[gid,day,bytes]) : [];
    if(!cap.length){await q('UPDATE caps SET limited=true WHERE gid=$1 AND day=$2',[gid,day]);return;}
    await q('INSERT INTO messages(gid,mid,uid,ts,edited,seq,body,expires) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(gid,mid) DO UPDATE SET body=excluded.body,edited=excluded.edited,seq=excluded.seq WHERE (messages.edited,messages.seq)<(excluded.edited,excluded.seq)',[gid,mid,uid,ts,m.edit_date||ts,u.update_id,c.seal(actual+':'+mid,body),ts+8*DAY]);
    return;
  }
  if(await seen())return;
  const action=adminButton ? String(cb.data||'') : '';
  async function home(notice=ui.home){
    const hold=await readHold(q,t);
    return say(notice+holdText(hold),keyboard([
      [[ui.list,'list'],[ui.add,'add']],[[ui.stats,'stats']],...pauseButtons(hold)
    ]));
  }
  if(adminButton&&action===later[1]){
    await q('DELETE FROM dialog WHERE id=1');
    await holdQueue(q,t,'manual');
    return home(ui.paused);
  }
  if(adminButton&&action.startsWith('digest_resume:')){
    await q('DELETE FROM dialog WHERE id=1');
    return home(await resumeQueue(q,t,action.slice('digest_resume:'.length))
      ?ui.resumed:ui.staleButton);
  }
  async function syncDirectory(g){
    if(!g||directory?.id!==(g.telegram_id||g.id))return g;
    if(directory.present===false && g.member){
      await q('DELETE FROM groups WHERE id=$1',[g.id]);
      const actual=g.telegram_id||g.id,title=c.read('group:'+g.id,g.title);
      [g]=await q('INSERT INTO groups(id,title,selected) VALUES($1,$2,true) RETURNING *',[actual,c.seal('group:'+actual,title)]);
    }else if(directory.present===true && !g.member){
      [g]=await q('UPDATE groups SET member=true WHERE id=$1 RETURNING *',[g.id]);
    }
    if(g.member)await remember(q,g.id,directory.users,c,t);
    if(typeof directory.forum==='boolean'&&g.forum!==directory.forum){
      [g]=await q('UPDATE groups SET forum=$2 WHERE id=$1 RETURNING *',[g.id,directory.forum]);
    }
    return g;
  }
  if(adminButton && action.startsWith('run:')){
    const [,token,days]=action.split(':');
    const d=await readDialog(q,t);
    if(d?.kind!=='run'||d.token!==token||!['1','2','7'].includes(days))return home();
    await q('DELETE FROM dialog WHERE id=1');
    const [g]=await q('SELECT * FROM groups WHERE id=$1 AND selected AND member AND active AND generation=$2',[d.gid,d.rev]);
    if(!g)return say(ui.settingsChanged);
    const end=t+1,start=end-Number(days)*DAY;
    const back=keyboard([[[ui.backToGroup,'show:'+g.id+':'+g.generation]]]);
    const count=await availableMessages(q,g.id,start,end,t);
    if(!count)return say(ui.nothingNew,back);
    if(count<MIN_MESSAGES)return say(ui.collected+count+ui.minimum+MIN_MESSAGES+'.',back);
    const pending=await q("SELECT 1 FROM jobs WHERE gid=$1 AND manual AND b-a=$2 AND state IN ('queued','running','sending') LIMIT 1",[g.id,Number(days)*DAY]);
    if(pending.length)return say(ui.inProgress,back);
    await q('INSERT INTO jobs(id,gid,a,b,expires,manual) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT DO NOTHING',[nonce(),g.id,start,end,t+7*DAY]);
    return say(ui.queuedFor+(g.dest==='owner'?ui.privateDelivery:ui.groupDelivery)+holdText(await readHold(q,t)),back);
  }
  if(adminButton && action.startsWith('confirmretry:')){
    const d=await readDialog(q,t);
    if(d?.kind!=='retry'||action!=='confirmretry:'+d.token)return home();
    await q('DELETE FROM dialog WHERE id=1');
    const [job]=await q("SELECT j.a,j.b FROM jobs j JOIN groups g ON g.id=j.gid WHERE j.id=$1 AND j.gid=$2 AND j.state IN ('unknown','failed') AND g.active AND g.member AND g.generation=$3",[d.job,d.gid,d.rev]);
    const ready=job&&await availableMessages(q,d.gid,job.a,job.b,t)>=MIN_MESSAGES;
    if(ready){
      await resetAttempts(q,d.job);
      await q("UPDATE jobs SET state='queued',lease=NULL,lease_end=0,parts=NULL,note='' WHERE id=$1",[d.job]);
    }
    return say(ready?ui.requeued+holdText(await readHold(q,t)):ui.fewer+MIN_MESSAGES+ui.changedOrInsufficient,keyboard([[[ui.list,'list'],[ui.menu,'home']]]));
  }
  if((adminMessage && m.text?.startsWith('/')) || (adminButton && ['home','list','stats'].includes(action)))await q('DELETE FROM dialog WHERE id=1');
  if(adminButton && action==='add') {
    const request=Math.floor(Math.random()*2000000000)+1;
    await dialog(q,{kind:'pick',request},t);
    return say(ui.selectGroup,{keyboard:[[{text:ui.chooseGroup,request_chat:{request_id:request,chat_is_channel:false,request_title:true}}]],resize_keyboard:true,one_time_keyboard:true});
  }
  if(adminMessage && m.chat_shared) {
    const d=await readDialog(q,t);
    if(d?.kind!=='pick'||d.request!==m.chat_shared.request_id)return home();
    const id=String(m.chat_shared.chat_id);
    if(!/^-\d{1,16}$/.test(id))return home();
    await q('DELETE FROM dialog WHERE id=1');
    let [g]=await q('UPDATE groups SET selected=true WHERE coalesce(telegram_id,id)=$1 RETURNING *',[id]);
    if(!g)[g]=await q('INSERT INTO groups(id,title,selected) VALUES($1,$2,true) ON CONFLICT(id) DO UPDATE SET selected=true RETURNING *',[id,c.seal('group:'+id,m.chat_shared.title||id)]);
    return card(q,await syncDirectory(g),c);
  }
  if(adminButton && action==='list') {
    const rows=await q('SELECT * FROM groups WHERE selected ORDER BY id');
    return say(rows.length?ui.list:ui.noGroups,keyboard([...rows.map(g=>[[c.read('group:'+g.id,g.title),'show:'+g.id+':'+g.generation]]),[[ui.add,'add'],[ui.menu,'home']]]));
  }
  if(adminButton && action==='stats') {
    const [pc]=await q('SELECT seen_at FROM digest_lock');
    const rows=await q("SELECT g.*, (SELECT count(*) FROM messages m JOIN authors au ON au.gid=m.gid AND au.uid=m.uid WHERE m.gid=g.id AND m.ts>=g.cursor_at AND m.ts<g.next_at AND m.expires>$1) AS waiting, (SELECT count(*) FROM jobs j WHERE j.gid=g.id AND j.state IN ('running','queued','sending')) AS pending, (SELECT count(*) FROM jobs j WHERE j.gid=g.id AND j.state='sent') AS delivered FROM groups g WHERE selected ORDER BY id",[t]);
    const hold=await readHold(q,t);
    const lines=[ui.lastSeen+
      (Number(pc.seen_at)?moscow(Number(pc.seen_at)):ui.notConnected)+holdText(hold)];
    for(const g of rows){
      const [j]=await q(`SELECT state,note,count,elapsed,lease_end,
        EXISTS(SELECT 1 FROM late_art a WHERE a.job_id=jobs.id AND a.slot='edit:v2'
          AND a.state IN ('queued','running','sending') AND a.expires>$2) AS waiting_art
        FROM jobs WHERE gid=$1 ORDER BY b DESC LIMIT 1`,[g.id,t]);
      const states={queued:ui.queued,running:ui.running,sending:ui.sending,sent:ui.sent,empty:ui.empty,unknown:ui.unknown,failed:ui.failed,cancelled:ui.cancelled,expired:ui.expired};
      if(j?.state==='queued'&&Number(j.lease_end)>t)states.queued=ui.retryAt+moscow(Number(j.lease_end));
      if(j?.waiting_art)states.sent=ui.updatingArt;
      const scheduled=localTime(g.next_at,g.zone);
      const next=g.active ? (Number(g.next_at)<=t?ui.waiting:ui.next)+scheduled+' '+g.zone : ui.inactive;
      const messageUnit=Number(j?.count)===1?ui.oneMessage:ui.messages;
      lines.push(c.read('group:'+g.id,g.title)+ui.buffered+g.waiting+ui.threshold+MIN_MESSAGES+')'+ui.waitingJobs+g.pending+ui.sevenDays+g.delivered+' · '+(j?(states[j.state]||j.state)+' ('+j.count+messageUnit+j.elapsed+ui.seconds+jobNote(j.note):ui.noReports)+next);
    }
    return say(lines.join('\n').slice(0,3900),keyboard([...pauseButtons(hold),[[ui.menu,'home']]]));
  }
  if(adminMessage && m.text && !m.text.startsWith('/')) {
    const d=await readDialog(q,t);
    if(!d?.gid)return home();
    const [g]=await q('SELECT * FROM groups WHERE id=$1 AND selected',[d.gid]);
    if(!g || g.generation!==d.rev)return home();
    const input=m.text.trim();
    if(d.kind==='time') {
      const [clock,zone,...extra]=input.split(/\s+/);
      if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)||!zone||extra.length)return say(ui.timePrompt);
      let next;try{next=nextBoundary(t,clock,zone);}catch{return say(ui.wrongTime);}
      await materialize(q,t,g.id);
      await q('UPDATE groups SET clock=$2,zone=$3,next_at=$4 WHERE id=$1',[g.id,clock,zone,next]);
    } else if(d.kind==='findtopic'&&g.forum) {
      const thread=parseThread(input,g.telegram_id||g.id);
      if(!thread)return say(ui.needTopic);
      const [known]=await q('SELECT closed FROM forum_topics WHERE gid=$1 AND thread=$2',[g.id,thread]);
      if(known?.closed)return say(ui.topicClosed);
      await q('INSERT INTO forum_topics(gid,thread) VALUES($1,$2) ON CONFLICT DO NOTHING',[g.id,thread]);
      await q('DELETE FROM dialog WHERE id=1');
      return say(ui.sendTo+thread+'?',keyboard([[[ui.select,'thread:'+g.id+':'+g.generation+':'+thread],[ui.back,'topics:'+g.id+':'+g.generation+':0']]]));
    } else if(d.kind==='forget') {
      if(!isUser(input))return say(ui.enterID);
      await forgetAuthor(q,g.id,input);
    }else return home();
    await bump(q,g.id);await q('DELETE FROM dialog WHERE id=1');
    return card(q,(await q('SELECT * FROM groups WHERE id=$1',[g.id]))[0],c);
  }
  if(adminButton && action.includes(':')) {
    const [op,id,rev,arg]=action.split(':');
    let [g]=await q('SELECT * FROM groups WHERE id=$1 AND selected',[id]);
    if(!g)return home();
    g=await syncDirectory(g);
    if(String(g.generation)!==rev || op==='show')return card(q,g,c);
    if((op==='styles'||op==='style')&&!illustrationsEnabled())return card(q,g,c);
    if(op==='styles'){
      const options=Object.entries(illustrationStyles).map(([key,label])=>[
        [(key===g.illustration_style?'✓ ':'')+label,'style:'+id+':'+rev+':'+key]
      ]);
      return say(ui.pickStyle,
        keyboard([...options,[[ui.back,'show:'+id+':'+rev]]]));
    }
    if(op==='style'){
      if(Object.hasOwn(illustrationStyles,arg)&&arg!==g.illustration_style){
        [g]=await q('UPDATE groups SET illustration_style=$2,generation=generation+1 WHERE id=$1 RETURNING *',[id,arg]);
      }
      return card(q,g,c);
    }
    if(op==='allow'||op==='people')return peopleMenu(q,g,c,t,/^\d{1,4}$/.test(arg)?Number(arg):0);
    if(['person','restore','revoke'].includes(op)){
      if(!isUser(arg))return peopleMenu(q,g,c,t);
      const [p]=await q('SELECT (SELECT label FROM participants WHERE gid=$1 AND uid=$2 AND seen_at>$3) AS label,EXISTS(SELECT 1 FROM authors WHERE gid=$1 AND uid=$2) AS allowed,EXISTS(SELECT 1 FROM author_exclusions WHERE gid=$1 AND uid=$2) AS excluded',[id,arg,t-7*DAY]);
      if(!p.label&&!p.allowed&&!p.excluded)return peopleMenu(q,g,c,t);
      if(op==='person'){
        const name=p.label?c.read('person:'+id+':'+arg,p.label)+' · ':'';
        const notice=p.excluded?ui.excluded:ui.included;
        const label=p.excluded?ui.restore:ui.exclude;
        const command=p.excluded?'restore':'revoke';
        return say(name+'ID '+arg+'\n'+notice,keyboard([[[label,command+':'+id+':'+rev+':'+arg]],[[ui.back,'people:'+id+':'+rev]]]));
      }
      if(op==='revoke')await forgetAuthor(q,id,arg);
      else if(p.excluded)await restoreAuthor(q,id,arg,t);
      else return peopleMenu(q,g,c,t);
      await bump(q,id);return peopleMenu(q,{...g,generation:g.generation+1},c,t);
    }
    if(op==='ondemand'){
      if(!g.active||!g.member)return say(ui.enableFirst,keyboard([[[ui.backToGroup,'show:'+id+':'+rev]]]));
      const token=nonce();await dialog(q,{kind:'run',token,gid:id,rev:g.generation},t);
      return say(ui.period+(g.dest==='owner'?ui.toPrivate:ui.toGroup),keyboard([[[ui.day,'run:'+token+':1'],[ui.twoDays,'run:'+token+':2'],[ui.week,'run:'+token+':7']],[[ui.back,'show:'+id+':'+rev]]]));
    }
    if(op==='retry'){
      const [j]=await q("SELECT id,b FROM jobs WHERE gid=$1 AND state IN ('unknown','failed') ORDER BY b DESC LIMIT 1",[id]);
      if(!g.active||!j)return card(q,g,c);
      const token=nonce();
      await dialog(q,{kind:'retry',token,gid:id,rev:g.generation,job:j.id},t);
      return say(ui.check+moscow(Number(j.b))+ui.mayExist,keyboard([[[ui.confirmRetry,'confirmretry:'+token],[ui.cancel,'home']]]));
    }
    if(op==='time'||op==='forget'){
      await dialog(q,{kind:op,gid:id,rev:g.generation},t);
      return say(op==='time'?ui.zonePrompt:ui.excludePrompt);
    }
    if(['dest','group','owner'].includes(op))return say(ui.destPrompt,keyboard([[[ui.groupOption,'deliver:'+id+':'+rev+':group'],[ui.ownerOption,'deliver:'+id+':'+rev+':owner']],[[ui.back,'show:'+id+':'+rev]]]));
    if(g.forum&&(op==='topics'||(op==='deliver'&&arg==='group')))return topicMenu(q,g,c,/^\d{1,5}$/.test(arg)?Number(arg):0);
    if(g.forum&&op==='findtopic'){
      await dialog(q,{kind:'findtopic',gid:id,rev:g.generation},t);
      return say(ui.topicDetails);
    }
    if(op==='remove')return say(ui.removePrompt,keyboard([[[ui.yesDisconnect,'delete:'+id+':'+rev],[ui.back,'show:'+id+':'+rev]]]));
    if(op==='delete'){await q('DELETE FROM groups WHERE id=$1',[id]);return home();}
    if(op==='start') {
      if(g.active)return card(q,g,c);
      if(!g.member)return say(ui.addFirst);
      await q('UPDATE groups SET active=true,cursor_at=$2,history_from=$2,next_at=$3 WHERE id=$1',[id,t,nextBoundary(t,g.clock,g.zone)]);
    }else if(op==='stop'){
      await resetWork(q,id);await q('DELETE FROM messages WHERE gid=$1',[id]);
      await q('DELETE FROM published_facts WHERE gid=$1',[id]);
      await q('UPDATE groups SET active=false WHERE id=$1',[id]);
    }else if(op==='deliver'||op==='thread'){
      let dest=arg,thread=null;
      if(op==='thread'){
        if(!g.forum||!/^\d{1,10}$/.test(arg)||Number(arg)>2147483647)return card(q,g,c);
        thread=Number(arg)||null;dest='group';
        if(thread&&!(await q('SELECT 1 FROM forum_topics WHERE gid=$1 AND thread=$2 AND NOT closed',[id,thread])).length)return topicMenu(q,g,c);
      }
      if(!['group','owner'].includes(dest))return card(q,g,c);
      if(dest===g.dest){
        if(g.dest_thread!==thread)await q('UPDATE groups SET dest_thread=$2,generation=generation+1 WHERE id=$1',[id,thread]);
        return card(q,(await q('SELECT * FROM groups WHERE id=$1',[id]))[0],c);
      }
      await q("UPDATE jobs SET state='cancelled',parts=NULL,lease=NULL WHERE gid=$1 AND state IN ('queued','running','sending','unknown','failed')",[id]);
      await q('DELETE FROM messages WHERE gid=$1',[id]);await q('DELETE FROM published_facts WHERE gid=$1',[id]);
      await q('UPDATE groups SET dest=$2,cursor_at=$3,history_from=$3,next_at=$4,dest_thread=$5 WHERE id=$1',[id,dest,t,nextBoundary(t,g.clock,g.zone),thread]);
    }else return card(q,g,c);
    await bump(q,id);return card(q,(await q('SELECT * FROM groups WHERE id=$1',[id]))[0],c);
  }
  return home();
}
