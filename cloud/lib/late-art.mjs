import {DAY,nonce} from './base.mjs';
import {readHold} from './guard.mjs';
import {memeSection} from './digest-format.mjs';
import {en,tr} from './i18n.mjs';

const LEASE=180, MAX_TRIES=3;
export const illustrationsEnabled=()=>process.env.ILLUSTRATIONS!=='false';
export const memesEnabled=()=>process.env.MEMES!=='false';

// One encrypted template per acknowledged post. Individual image attempts
// share the draft, preventing a later edit from removing an earlier image.
const stale={status:'stale'};
const chatId=(j,owner)=>String(j.dest==='owner'?owner:j.telegram_id||j.gid);
const context=(j,owner)=>JSON.stringify(['edit:v2',j.id,j.gid,j.sent_id,j.dest,
  String(owner),chatId(j,owner),j.forum,j.dest_thread]);
const encode=(c,j,owner,state)=>c.seal(context(j,owner),state);

export function jpegBytes(value){
  if(typeof value!=='string'||value.length>374000||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))return null;
  const bytes=Buffer.from(value,'base64');
  if(bytes.length<64||bytes.length>280000||bytes[0]!==255||bytes[1]!==216||
     bytes[bytes.length-2]!==255||bytes[bytes.length-1]!==217)return null;
  return bytes;
}

const tag=id=>'<img src="tg://photo?id='+id+'"/>';
const photoNames=html=>[...html.matchAll(/<img src="tg:\/\/photo\?id=([A-Za-z0-9_-]+)"\/>/g)].map(m=>m[1]);

// Only server-rendered HTML reaches this helper. Existing pictures can be
// referenced by their Telegram file_id, new ones require a multipart upload.
export function illustratedForm(route,markdown,files){
  const media=[];
  const form=new FormData();
  for(const [id,value] of files){
    if(!markdown.includes(tag(id)))continue;
    const upload=Buffer.isBuffer(value);
    if(upload)form.append(id,new Blob([value],{type:'image/jpeg'}),id+'.jpg');
    media.push({id,media:{type:'photo',media:upload?'attach://'+id:value}});
  }
  if(!media.length)return null;
  for(const [key,value] of Object.entries(route))form.append(key,String(value));
  const html=markdown.replace(/^# (.+)$/m,'<h1>$1</h1>').replace(/^## (.+)$/gm,'<h2>$1</h2>');
  form.append('rich_message',JSON.stringify({html,media,skip_entity_detection:true}));
  return form;
}

function render(draft){
  const body=draft.body.join('\n\n');
  return [body,memeSection(draft.slides,true,!body,draft.label)].filter(Boolean).join('\n\n');
}

// File IDs are supplied only by the authenticated Bot API response, in visual
// order (not multipart order). Keep the encrypted JPEG when an ID is absent.
function savedPhotos(message,draft){
  const blocks=message?.rich_message?.blocks;
  if(!Array.isArray(blocks))return false;
  const photos=blocks.flatMap(block=>block.type==='slideshow'?block.blocks||[]:block.type==='photo'?[block]:[]);
  const names=photoNames(render(draft));
  if(photos.length!==names.length||photos.some(p=>p.type!=='photo'))return false;
  for(const [i,photo] of photos.entries()){
    const id=Array.isArray(photo.photo)?photo.photo.at(-1)?.file_id:null;
    if(typeof id==='string'&&/^[A-Za-z0-9_-]{1,512}$/.test(id))draft.media[names[i]]={file:id};
  }
  return true;
}

const titleKey=s=>s.normalize('NFC').trim().replace(/ +/g,' ').toLocaleLowerCase(en?'en':'ru').replaceAll('ё','е').replace(/[‐‑–—]/g,'-');
function targetFor(art,draft){
  if(art.slot.startsWith('meme:')){
    const slide=draft.slides.findIndex(s=>s.slot===Number(art.slot.at(-1))&&!s.photo);
    return slide>=0?{slide}:null;
  }
  // An art slot is a plan index, not a heading index. Never insert an image
  // under a guessed heading when an old worker did not report the topic.
  const topic=art.topic??art.subject;
  const key=typeof topic==='string'?titleKey(topic.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')):'';
  const indices=[];
  for(const [i,part] of draft.body.entries()){
    if(!part.startsWith('<h2>')||!part.endsWith('</h2>')||draft.body[i+1]?.startsWith('<img '))continue;
    if(!key||titleKey(part.slice(4,-5))===key)indices.push(i);
  }
  return indices.length===1?{heading:indices[0]}:null;
}

export function pendingArt(c,j,owner,t,requests,readyFiles,markdown,source){
  const expires=Math.min(t+DAY,Number(j.parts_exp),Number(j.expires));
  if(!illustrationsEnabled()||expires<=t+60||!source||(!readyFiles&&!requests?.length))return null;
  const {body,slides,files,message}=source;
  if(message?.chat&&String(message.chat.id)!==chatId(j,owner))return null;
  if(message&&message.message_id!==j.sent_id)return null;
  const draft={label:tr('Мемы дня','Memes of the day'),
    body:body?body.split('\n\n'):[],slides:slides.map(({slot,line,photo})=>({slot,line,photo})),media:{}};
  if(render(draft)!==markdown)return null;
  const names=photoNames(markdown);
  for(const id of names){
    const bytes=files.get(id);
    if(!bytes)return null;
    draft.media[id]={jpeg:bytes.toString('base64')};
  }
  if(!readyFiles)savedPhotos(message,draft);
  const items=[];
  function add(art,target,delay){
    if(items.length>=6||items.some(x=>x.art.slot===art.slot||
        (target.slide!=null&&target.slide===x.target.slide)||
        (target.heading!=null&&target.heading===x.target.heading)))return;
    items.push({n:items.length,art,target,tries:0,due:Math.min(t+delay,expires-61)});
  }
  // A plain fallback needs a single edit to restore all prepared pictures.
  if(readyFiles&&names.length){
    const name=names.find(id=>!id.startsWith('meme'))||names[0];
    add({slot:(name.startsWith('meme')?'meme:':'art:')+'prepared:'+name,jpeg:draft.media[name].jpeg},{prepared:true},0);
  }
  for(const art of Array.isArray(requests)?requests.slice(0,6):[]){
    if(typeof art?.slot!=='string'||!/^(art|meme):[0-2]$/.test(art.slot))continue;
    if(art.slot.startsWith('meme:')&&!memesEnabled())continue;
    const target=targetFor(art,draft);
    if(!target)continue;
    // The worker receives the isolated drawing contract, never the draft.
    const task={slot:art.slot,issue:j.id,style:art.style==='red_ink'?'red_ink':'gazette'};
    if(typeof art.scene==='string'&&art.scene.trim())task.scene=art.scene;
    else if(typeof art.subject==='string'&&art.subject.trim()&&art.subject.length<=60)task.subject=art.subject;
    else continue;
    if(typeof art.reading==='string'&&typeof art.foil==='string'){
      task.reading=art.reading;task.foil=art.foil;
    }
    if(Buffer.byteLength(JSON.stringify(task))<=16384)add(task,target,600);
  }
  if(!items.length)return null;
  return {body:encode(c,j,owner,{items,draft}),expires,next:Math.min(...items.map(x=>x.due))};
}

const live=`SELECT j.id,j.gid,j.sent_id,g.dest,g.dest_thread,g.telegram_id,g.forum,
    a.id AS row_id,a.expires,a.body,a.state,a.lease,a.lease_end
    FROM late_art a JOIN jobs j ON j.id=a.job_id JOIN groups g ON g.id=j.gid
    WHERE j.state='sent' AND j.sent_id>0 AND g.member AND g.active AND g.selected
      AND a.slot='edit:v2' AND a.state IN ('queued','running','sending')
      AND a.expires>$1 AND j.expires>$1
      AND NOT EXISTS(SELECT 1 FROM forum_topics f WHERE f.gid=g.id AND f.thread=g.dest_thread
        AND f.closed AND g.forum AND g.dest='group')`;

async function store(q,c,j,owner,state,lease=null,until=null,terminal='failed'){
  const items=state?.items||[];
  const active=items.find(a=>a.stage);
  const next=items.length?(until??Math.min(...items.map(a=>a.due))):0;
  const status=items.length?(active?.stage||'queued'):terminal;
  const body=items.length?encode(c,j,owner,state):null;
  await q(`UPDATE late_art SET body=$2,state=$3,lease=$4,lease_end=$5,
    attempts=$6,sent_id=$7 WHERE id=$1`,
    [j.row_id,body,status,lease,next,active?.tries||0,status==='sent'?j.sent_id:null]);
}

async function readArt(q,c,j,owner){
  let state;
  try{state=c.read(context(j,owner),j.body);}
  catch{
    // Do not redirect a queued edit if the chat, owner or forum route changes.
    await store(q,c,j,owner,null);
    return null;
  }
  if(!illustrationsEnabled())state.items=[];
  else if(!memesEnabled()){
    // Keep published content intact. A plain fallback has no photos yet.
    if(state.items.some(a=>a.target.prepared)){
      for(const slide of state.draft.slides){
        if(!slide.photo?.startsWith('meme'))continue;
        delete state.draft.media[slide.photo];
        slide.photo=null;
      }
    }
    state.items=state.items.filter(a=>!a.art.slot.startsWith('meme:'));
  }
  if(!state.items.length){
    await store(q,c,j,owner,null);
    return null;
  }
  return state;
}

export async function claimArt(q,c,t,owner,claimKey){
  // Old reply tasks have no editable template. Never post those as replies.
  await q("DELETE FROM late_art WHERE expires<=$1 OR slot<>'edit:v2' OR NOT $2::boolean",
    [t,illustrationsEnabled()]);
  if(!illustrationsEnabled())return {status:'idle'};
  for(let i=0;i<8;i++){
    const [j]=await q(live+` AND (a.lease_end<=$2 OR a.lease=$3)
      ORDER BY (a.lease=$3) DESC NULLS LAST,a.lease_end,a.expires,a.id LIMIT 1`,[t+60,t,claimKey]);
    if(!j)break;
    const state=await readArt(q,c,j,owner);
    if(!state)continue;
    const previous=state.items.find(a=>a.stage);
    const replay=previous&&j.lease===claimKey&&Number(j.lease_end)>t;
    if(previous?.stage==='sending'){
      if(replay)break;
      // The update might have reached Telegram before the DB commit failed.
      applyPicture(state.draft,previous);
    }
    if(previous&&!replay&&previous.tries>=MAX_TRIES){
      state.items=state.items.filter(x=>x!==previous);
      await store(q,c,j,owner,state);
      continue;
    }
    const item=previous||state.items.find(a=>a.due<=t);
    if(!item){
      await store(q,c,j,owner,state);
      continue;
    }
    if(!replay)item.tries++;
    item.stage='running';
    const lease=claimKey&&(replay||j.lease!==claimKey)?claimKey:nonce();
    await store(q,c,j,owner,state,lease,t+LEASE);
    return {status:'art',id:j.row_id+':'+item.n,lease,art:item.art,expires:Number(j.expires)};
  }
  return {status:'idle'};
}

function applyPicture(draft,item){
  const id='late'+item.n;
  if(item.target.prepared||draft.media[id])return;
  draft.media[id]={jpeg:item.art.jpeg};
  const {slide,heading}=item.target;
  if(slide!=null)draft.slides[slide].photo=id;
  else draft.body[heading]+='\n\n'+tag(id);
}

export async function artAction(input,{db,c,t,owner,send,log=()=>{}}){
  const match=/^([A-Za-z0-9_-]{1,100}):([0-5])$/.exec(String(input.id||''));
  if(!match||typeof input.lease!=='string'||!input.lease)return stale;
  async function locked(q,stage,run){
    const [j]=await q(live+' AND a.id=$2 AND a.lease=$3 AND a.lease_end>$4',
      [t+60,match[1],input.lease,t]);
    if(!j)return stale;
    const state=await readArt(q,c,j,owner);
    const item=state?.items.find(a=>a.n===Number(match[2])&&a.stage===stage);
    if(!item)return stale;
    const save=(lease,until)=>store(q,c,j,owner,state,lease,until);
    async function finish(status,diagnostic,until=null){
      state.items=state.items.filter(x=>x!==item);
      await store(q,c,j,owner,state,null,until,status);
      log('art_'+status);
      return {status,...(diagnostic&&{diagnostic})};
    }
    async function defer(delay,diagnostic){
      const wait=Number.isSafeInteger(delay)&&delay>0?delay:item.tries===1?600:3600;
      // A rate limit applies to every pending edit of this post, even when
      // the active image has just exhausted its own attempt budget.
      const until=diagnostic==='tg_edit_429'?t+wait:null;
      if(item.tries>=MAX_TRIES||t+wait>=Number(j.expires)-60)return finish('failed',diagnostic,until);
      item.due=t+wait;
      delete item.stage;
      await save(null,until);
      return {status:'queued',...(diagnostic&&{diagnostic})};
    }
    if(await readHold(q,t)){
      item.tries--;delete item.stage;
      await save();
      return stale;
    }
    return run({j,item,draft:state.draft,save,finish,defer});
  }
  const result=await db(q=>locked(q,'running',async({j,save,defer,item})=>{
    if(input.op==='art_heartbeat'){
      await q("UPDATE late_art SET lease_end=$2 WHERE id=$1 AND state='running' AND lease=$3",
        [j.row_id,t+LEASE,input.lease]);
      return {status:'ok'};
    }
    if(input.op==='art_defer'){
      log('art_deferred');
      return defer(input.retry_after);
    }
    if(input.op!=='art_finish')return stale;
    if(!jpegBytes(input.jpeg)){
      log('art_image_invalid');
      return defer();
    }
    // A crash cannot lose the generated JPEG or change the edit target.
    item.art={slot:item.art.slot,jpeg:item.art.jpeg||input.jpeg};
    item.stage='sending';
    await save(input.lease,t+90);
    return {status:'send'};
  }));
  if(result.status!=='send')return result;
  return db(q=>locked(q,'sending',async({j,item,draft,finish,defer})=>{
    const route={chat_id:chatId(j,owner),message_id:j.sent_id};
    const updated=structuredClone(draft);
    applyPicture(updated,item);
    const files=new Map(Object.entries(updated.media).map(([id,m])=>[id,m.file||jpegBytes(m.jpeg)]));
    if([...files.values()].some(x=>!x))return finish('failed','art_image_invalid');
    const form=illustratedForm(route,render(updated),files);
    if(!form)return finish('failed','art_image_invalid');
    let message;
    try{message=await send('editMessageText',form,21000);}
    catch(error){
      if(error?.code===400&&error.notModified===true){
        Object.assign(draft,updated);
        return finish('sent');
      }
      const code=Number.isInteger(error?.code)&&error.code>=400&&error.code<600?
        'tg_edit_'+error.code:'tg_edit_transport';
      log(code);
      if([400,403].includes(error?.code))return finish('failed',code);
      // A timeout may mean that the edit landed. Preserve the addition so
      // any later edit is cumulative even when this acknowledgement was lost.
      if(error?.code!==429)Object.assign(draft,updated);
      return defer(error?.code===429?Number(error.retry):null,code);
    }
    Object.assign(draft,updated);
    if(message?.message_id!==j.sent_id||String(message?.chat?.id)!==route.chat_id||
       !savedPhotos(message,draft)){
      log('tg_edit_unconfirmed');
      return defer(null,'tg_edit_unconfirmed');
    }
    return finish('sent');
  }));
}
