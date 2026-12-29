import {ui} from './i18n.mjs';
import {DAY,keyboard} from './base.mjs';

export function isPresent(member){
  return ['member','administrator','creator'].includes(member?.status)||(member?.status==='restricted'&&member.is_member===true);
}

// Only an authenticated owner interaction may trigger remote directory lookups.
export async function lookupGroup(update,owner,botId,call,db){
  const cb=update.callback_query,m=update.message;
  let id;
  if(m?.chat?.type==='private'&&String(m.from?.id)===owner&&String(m.chat.id)===owner)id=m.chat_shared?.chat_id;
  if(cb?.message?.chat?.type==='private'&&String(cb.from?.id)===owner&&String(cb.message.chat.id)===owner){
    const [action,gid]=String(cb.data||'').split(':');
    if(['show','allow','start','ondemand','dest'].includes(action)){
      id=gid;
      if(db&&/^-\d{1,16}$/.test(gid)){
        const [g]=await db(q=>q('SELECT coalesce(telegram_id,id) AS actual FROM groups WHERE id=$1 AND selected',[gid]));
        if(!g)return;
        id=g.actual;
      }
    }
  }
  if(!/^-\d{1,16}$/.test(String(id)))return;
  return fetchDirectory(id,botId,call);
}

async function fetchDirectory(id,botId,call){
  if(!/^\d+$/.test(botId))return;
  const [membership,admins,chat]=await Promise.allSettled([
    call('getChatMember',{chat_id:id,user_id:Number(botId)},3500),
    call('getChatAdministrators',{chat_id:id},3500),
    call('getChat',{chat_id:id},3500),
  ]);
  const result={id:String(id),users:[]};
  if(membership.status==='fulfilled')result.present=isPresent(membership.value);
  if(admins.status==='fulfilled')result.users=admins.value.map(x=>x.user);
  if(chat.value?.id&&String(chat.value.id)===String(id))result.forum=chat.value.is_forum===true;
  return result;
}

export async function repairPending(db,c,t,botId,call){
  const pending=await db(q=>q(`UPDATE groups SET checked_at=$1 WHERE id=(
    SELECT id FROM groups WHERE selected AND NOT member AND checked_at<$1::bigint-3600 ORDER BY checked_at,id LIMIT 1)
    RETURNING id,telegram_id,generation`,[t]));
  if(!pending.length)return;
  const g=pending[0],info=await fetchDirectory(g.telegram_id||g.id,botId,call);
  if(!info?.present)return;
  await db(async q=>{
    const saved=await q('UPDATE groups SET member=true WHERE id=$1 AND selected AND NOT member AND generation=$2 AND checked_at=$3 RETURNING id',[g.id,g.generation,t]);
    if(saved.length)await remember(q,g.id,info.users,c,t);
  });
}

export async function remember(q,gid,users,c,t){
  const unique=new Map();
  for(const u of users){
    if(!u||u.is_bot||!/^\d{1,16}$/.test(String(u.id))||!u.first_name)continue;
    const name=[u.first_name,u.last_name,u.username?'@'+u.username:''].filter(Boolean).join(' ').replace(/[\p{C}\s]+/gu,' ').trim().slice(0,64);
    unique.set(String(u.id),name);
  }
  if(!unique.size)return;
  const entries=Array.from(unique,([uid,name])=>({uid,label:c.seal('person:'+gid+':'+uid,name)}));
  // Limit discovery per group. Known participants can still refresh at capacity.
  await q(`WITH incoming AS (SELECT v.* FROM jsonb_to_recordset($2::text::jsonb) AS v(uid text,label text)
      WHERE NOT EXISTS(SELECT 1 FROM author_exclusions x WHERE x.gid=$1 AND x.uid=v.uid)),
    known AS (SELECT p.uid FROM participants p WHERE p.gid=$1),
    fresh AS (SELECT * FROM incoming WHERE uid NOT IN (SELECT uid FROM known) ORDER BY uid LIMIT (SELECT greatest(0,2000-count(*)) FROM known))
    INSERT INTO participants(gid,uid,label,seen_at)
    SELECT $1,uid,label,$3::bigint FROM (SELECT * FROM fresh UNION ALL SELECT * FROM incoming WHERE uid IN (SELECT uid FROM known)) i
    ON CONFLICT(gid,uid) DO UPDATE SET label=excluded.label,seen_at=excluded.seen_at WHERE participants.seen_at<excluded.seen_at-300`,[gid,JSON.stringify(entries),t]);
}

export async function peopleMenu(q,g,c,t,page=0){
  const listed='WITH listed AS (SELECT uid FROM participants WHERE gid=$1 AND seen_at>$2 UNION SELECT uid FROM authors WHERE gid=$1 UNION SELECT uid FROM author_exclusions WHERE gid=$1) ';
  const [{n}]=await q(listed+'SELECT count(*) AS n FROM listed',[g.id,t-7*DAY]);
  const pages=Math.max(1,Math.ceil(Number(n)/8));
  page=Math.min(Math.max(0,page),pages-1);
  const rows=await q(listed+'SELECT l.uid,p.label,x.uid AS excluded FROM listed l LEFT JOIN participants p ON p.gid=$1 AND p.uid=l.uid AND p.seen_at>$2 LEFT JOIN author_exclusions x ON x.gid=$1 AND x.uid=l.uid ORDER BY l.uid LIMIT 8 OFFSET $3',[g.id,t-7*DAY,page*8]);
  const key=(op,arg)=>op+':'+g.id+':'+g.generation+(arg===undefined?'':':'+arg);
  const buttons=rows.map(p=>{
    const mark=p.excluded?'⊘ ':'';
    const label=p.label?c.read('person:'+g.id+':'+p.uid,p.label):'ID '+p.uid;
    return [[mark+label,key('person',p.uid)]];
  });
  const nav=[];if(page)nav.push(['←',key('people',page-1)]);if(page+1<pages)nav.push(['→',key('people',page+1)]);
  if(nav.length)buttons.push(nav);
  buttons.push([[ui.forget,key('forget')],[ui.backToGroup,key('show')]]);
  return {text:ui.peoplePrompt,reply_markup:keyboard(buttons)};
}
