import {ui} from './i18n.mjs';
import {keyboard} from './base.mjs';

export async function migrateGroup(q,oldId,newId){
  oldId=String(oldId);newId=String(newId);
  if(!/^-[1-9]\d{0,11}$/.test(oldId)||!Number.isSafeInteger(Number(newId))||
     Number(newId)>-1000000000001||Number(newId)<-1997852516352)return false;
  const [g]=await q('SELECT * FROM groups WHERE id=$1 AND selected',[oldId]);
  if(!g||g.telegram_id)return g?.telegram_id===newId;
  const [collision]=await q('SELECT selected FROM groups WHERE id=$1 OR telegram_id=$1',[newId]);
  if(collision?.selected)return false;
  if(collision)await q('DELETE FROM groups WHERE id=$1 AND NOT selected',[newId]);
  // Basic chats and their successors have independent Telegram message counters.
  // Preserve the old source namespace, including encrypted records and opt-outs.
  await q('UPDATE messages SET mid=-mid WHERE gid=$1 AND mid>0',[oldId]);
  await q('UPDATE published_facts SET mid=-mid WHERE gid=$1 AND mid>0',[oldId]);
  await q("UPDATE jobs SET state='queued',parts=NULL,snapshot=NULL,lease=NULL,lease_end=0 WHERE gid=$1 AND state IN ('queued','running')",[oldId]);
  await q('UPDATE groups SET telegram_id=$2,generation=generation+1,checked_at=0 WHERE id=$1',[oldId,newId]);
  return true;
}

export function sourceScope(group,mid){
  return (mid<0?group.gid:group.telegram_id||group.gid)+':'+Math.abs(mid);
}

export async function observeTopic(q,gid,m,c){
  if(m.chat?.is_forum!==true)return;
  await q('UPDATE groups SET forum=true WHERE id=$1 AND NOT forum',[gid]);
  const thread=m.message_thread_id||((m.forum_topic_created&&m.message_id)||0);
  if(!Number.isSafeInteger(thread)||thread<=1||(!m.is_topic_message&&!m.forum_topic_created))return;
  const root=m.reply_to_message;
  const name=m.forum_topic_created?.name||m.forum_topic_edited?.name||
    (root?.message_id===thread&&root.chat?.id===m.chat.id&&root.forum_topic_created?.name);
  const label=name?c.seal('topic:'+gid+':'+thread,String(name).slice(0,128)):null;
  const closed=m.forum_topic_closed?true:m.forum_topic_reopened?false:null;
  const namedAt=label?(m.forum_topic_created||m.forum_topic_edited?m.message_id:thread):0;
  await q(`INSERT INTO forum_topics(gid,thread,label,closed,named_at,state_at) VALUES($1,$2,$3,coalesce($4,false),$5,$6)
    ON CONFLICT(gid,thread) DO UPDATE SET
    label=CASE WHEN excluded.named_at>forum_topics.named_at THEN excluded.label ELSE forum_topics.label END,
    closed=CASE WHEN excluded.state_at>forum_topics.state_at THEN excluded.closed ELSE forum_topics.closed END,
    named_at=greatest(forum_topics.named_at,excluded.named_at),state_at=greatest(forum_topics.state_at,excluded.state_at)
    WHERE excluded.named_at>forum_topics.named_at OR excluded.state_at>forum_topics.state_at`,[gid,thread,label,closed,namedAt,closed===null?0:m.message_id]);
}

export async function targetName(q,g,c){
  if(g.dest==='owner')return ui.privateChat;
  if(!g.forum)return ui.groupChat;
  if(!g.dest_thread)return ui.generalTopic;
  const [topic]=await q('SELECT label FROM forum_topics WHERE gid=$1 AND thread=$2',[g.id,g.dest_thread]);
  return topic?.label?c.read('topic:'+g.id+':'+g.dest_thread,topic.label):ui.thread+g.dest_thread;
}

export async function topicMenu(q,g,c,page=0){
  const [{n}]=await q('SELECT count(*) AS n FROM forum_topics WHERE gid=$1 AND NOT closed',[g.id]);
  page=Math.min(Math.max(0,page),Math.max(0,Math.ceil(Number(n)/8)-1));
  const topics=await q('SELECT thread,label FROM forum_topics WHERE gid=$1 AND NOT closed ORDER BY thread LIMIT 8 OFFSET $2',[g.id,page*8]);
  const button=(label,op,arg)=>[label,[op,g.id,g.generation,arg].join(':')];
  const rows=[[button(ui.generalTopic,'thread',0)],...topics.map(x=>[button(x.label?c.read('topic:'+g.id+':'+x.thread,x.label):ui.thread+x.thread,'thread',x.thread)])];
  const nav=[];if(page)nav.push(button('←','topics',page-1));if((page+1)*8<Number(n))nav.push(button('→','topics',page+1));
  if(nav.length)rows.push(nav);
  rows.push([button(ui.otherTopic,'findtopic','')],[[ui.back,'dest:'+g.id+':'+g.generation]]);
  return {text:ui.chooseTopic,reply_markup:keyboard(rows)};
}

export function parseThread(text,chat){
  let id=text;
  if(!/^\d+$/.test(text)){
    let url;try{url=new URL(text);}catch{return null;}
    if(url.origin!=='https://t.me'||url.username||url.password)return null;
    const parts=url.pathname.match(/^\/c\/(\d+)\/(\d+)(?:\/(\d+))?\/?$/);
    if(!parts||Number(parts[1])!==-Number(chat)-1000000000000)return null;
    id=url.searchParams.get('thread')||parts[2];
  }
  return /^\d{1,10}$/.test(id)&&Number(id)>1&&Number(id)<=2147483647?Number(id):null;
}

// getChat/getChatMember can carry Telegram's authenticated migration redirect
// even when the original service update predates this deployment.
export async function refreshForums(db,c,t,botId,call,force=false,only=null){
  const liveTitles=new Map();
  const groups=await db(q=>q(`SELECT id,telegram_id,title FROM groups WHERE selected AND member
    AND ($2 OR checked_at<$1::bigint-86400) AND ($3::text IS NULL OR id=$3 OR telegram_id=$3) ORDER BY checked_at LIMIT 8`,[t,force,only]));
  for(const g of groups){
    let actual=g.telegram_id||g.id;
    const inspect=async id=>Promise.allSettled([call('getChat',{chat_id:id},3000),call('getChatMember',{chat_id:id,user_id:Number(botId)},3000)]);
    let results=await inspect(actual);
    const returned=results[0].value?.id;
    const redirect=results.find(r=>r.status==='rejected'&&r.reason?.migrate)?.reason.migrate||
      (returned&&String(returned)!==actual?returned:null);
    if(redirect&&!g.telegram_id){
      const linked=await db(q=>migrateGroup(q,g.id,redirect));
      if(!linked)continue;
      actual=String(redirect);results=await inspect(actual);
    }
    const chat=results[0].value;
    if(!chat||String(chat.id)!==actual)continue;
    const scope='group:'+g.id;
    if(typeof chat.title==='string'&&chat.title.trim())liveTitles.set(g.id,chat.title);
    const title=liveTitles.has(g.id) && c.read(scope,g.title)!==chat.title
      ? c.seal(scope,chat.title) : g.title;
    await db(q=>q(`UPDATE groups SET forum=$2,checked_at=$3,title=$5
      WHERE id=$1 AND coalesce(telegram_id,id)=$4 AND title=$6 AND selected AND member`,
      [g.id,chat.is_forum===true,t,actual,title,g.title]));
  }
  return liveTitles;
}
