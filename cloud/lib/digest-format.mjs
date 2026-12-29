import {en, tr} from './i18n.mjs';

const roles={
  decision:tr('Решили','Decision'), action:tr('Следующий шаг','Next step'),
  blocker:tr('Препятствие','Blocker'), question:tr('Открытый вопрос','Open question'),
  topic:'', visual:tr('На изображении','In the image'), extract:''
};
const genericTitles=new Set([
  'тема','темы','обсуждение','обсуждения','решение','решения','задачи','действия',
  'следующие шаги','вопросы','открытые вопросы','блокеры','прочее','разное',
  'topic','topics','discussion','discussions','decision','decisions','tasks','actions',
  'action items','next steps','questions','open questions','blockers','other','miscellaneous'
]);
const key=s=>s.normalize('NFC').toLocaleLowerCase(en?'en':'ru').replaceAll('ё','е').replace(/[‐‑–—]/g,'-');

function topicTitle(value){
  if(typeof value!=='string')return '';
  const title=value.normalize('NFC').trim().replace(/ +/g,' ');
  if(!/^[\p{L}\p{N} ,.+()'/«»‘’“”&–—‑?!:-]{1,60}$/u.test(title)||!/[\p{L}\p{N}]/u.test(title)||genericTitles.has(key(title))||
     /(?:www\.|[a-z\d-]+\.[a-z]{2,})/i.test(title))return '';
  return title;
}

// Telegram treats text inside HTML blocks in Rich Markdown as literal text.
// Only escape HTML delimiters, leaving punctuation and actual backslashes intact.
function htmlText(text){
  return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

const priority=['decision','topic','action','blocker','question','visual','extract'];
const maxBytes=32768;
function messageUrl(gid,m){
  if(m.legacy)return '';
  const channel=-Number(gid)-1000000000000;
  if(!Number.isSafeInteger(channel)||channel<1||channel>997852516352)return '';
  const thread=Number.isSafeInteger(m.thread)&&m.thread>0&&m.thread!==m.id?m.thread+'/':'';
  return 'https://t.me/c/'+channel+'/'+thread+m.id;
}
function safeText(body){
  return body.replace(/(?:https?:\/\/|www\.|t\.me\/)\S+|@[\w]+|\b(?:[a-z\d-]+\.)+[a-z]{2,}\S*/gi,'')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').trim();
}

function linkedText(body,span,url){
  const i=span?body.indexOf(span):-1;
  if(!url||i<0)return htmlText(body);
  return htmlText(body.slice(0,i))+'<a href="'+url+'">'+htmlText(span)+'</a>'+htmlText(body.slice(i+span.length));
}

export function memeCaption(value,source,gid){
  if(typeof value!=='string'||value.length>160)return '';
  const clean=safeText(value).replace(/\s+/gu,' ').trim();
  if(!/[\p{L}\p{N}]/u.test(clean))return '';
  return linkedText(clean,clean,messageUrl(gid,source));
}

export function memeSection(slides,withImages,standalone=false){
  if(!slides.length)return '';
  const title=tr('Мемы дня','Memes of the day');
  const parts=[standalone?'# '+title:'<h2>'+title+'</h2>'];
  const pictured=withImages?slides.filter(s=>s.photo):[];
  if(pictured.length){
    const tag=pictured.length===1?'figure':'tg-slideshow';
    const images=pictured.map(s=>'<img src="tg://photo?id='+s.photo+'"/>').join('');
    const caption=pictured.map(s=>s.line).join(' · ');
    parts.push('<'+tag+'>'+images+'<figcaption>'+caption+'</figcaption></'+tag+'>');
  }
  for(const s of slides)if(!withImages||!s.photo)parts.push('<p>'+s.line+'</p>');
  return parts.join('\n\n');
}

function sectionMarkdown(section,photos){
  const {title,selected}=section;
  if(section.excerpt){
    return '## '+title+'\n\n'+selected.map(b=>'<blockquote>'+b.line+'</blockquote>').join('\n\n');
  }
  const parts=['<h2>'+htmlText(title)+'</h2>'];
  const photo=photos.get(title);
  if(photo)parts.push('<img src="tg://photo?id='+photo+'"/>');
  let quoted=false;
  for(const b of selected){
    if(b.quotation&&!quoted){
      parts.push('<p>'+b.plain+'</p>',b.quotation);quoted=true;
    }else{
      parts.push('<p>'+b.line+'</p>');
    }
  }
  return parts.join('\n\n');
}

export function render(items,messages,gid,start,end,zone,partial,published=[],photos=new Map(),reserveBytes=0){
  const sources=new Map(messages.map(m=>[m.id,m]));
  if(!Array.isArray(items)||!items.length||items.length>40)throw Error('invalid result');
  const sections=new Map();
  for(const item of items){
    const m=sources.get(item?.id);
    const visual=item?.kind==='visual';
    if(!m||!Number.isSafeInteger(m.id)||(m.id<1&&!(m.legacy&&m.id<0))||!Object.hasOwn(roles,item.kind)||typeof item.quote!=='string'||
       (visual?(!m.media||item.quote!==''):(!item.quote.trim()||!m.text.includes(item.quote)))||
       typeof item.text!=='string'||!item.text.trim()||item.text.length>420)throw Error('invalid evidence');
    const excerpt=item.kind==='extract'&&!m.prior;
    const body=excerpt?item.quote:item.text;
    if(body.length>500)throw Error('oversized excerpt');
    const clean=safeText(body);
    if(!clean)continue;
    const title=excerpt?tr('Выдержки из переписки','Chat excerpts'):
      topicTitle(item.topic)||tr('Обсуждение','Discussion');
    const topicKey=(excerpt?'extract:':'topic:')+key(title);
    if(!sections.has(topicKey))sections.set(topicKey,{title,excerpt,bullets:[],selected:[]});
    const section=sections.get(topicKey),role=roles[item.kind];
    const fact=section.title+' — '+(role?role+' — ':'')+clean;
    if(section.bullets.some(b=>b.id===m.id&&b.fact===fact))continue;
    const url=messageUrl(gid,m);
    const parent=sources.get(m.reply);
    const quote=item.quote.trim();
    const phrase=[item.anchor,quote].find(a=>typeof a==='string'&&a.length>=4&&a.length<=80&&
      clean.includes(a)&&/[\p{L}\p{N}]/u.test(a));
    const anchor=phrase||(clean.length<=80?clean.replace(/[.!?…]+$/u,''):'');
    const plain=htmlText(clean),line=linkedText(clean,excerpt?clean:anchor,url);
    const quotation=!m.prior&&!excerpt&&!visual&&item.show_quote===true&&quote.length>=8&&quote.length<=220&&
      safeText(quote)===quote&&!key(clean).includes(key(quote))?
      '<blockquote>'+tr('«','“')+linkedText(quote,quote,url)+tr('»','”')+'</blockquote>':'';
    section.bullets.push({id:m.id,kind:item.kind,fact,line,plain,quotation,parent:parent?.id});
  }

  if(!sections.size)return '';
  const header=[partial?tr('# Итоги доступной части переписки','# Partial chat digest'):
    tr('# Итоги переписки','# Chat digest')];
  const ordered=[...sections.values()].sort((a,b)=>Number(a.excerpt)-Number(b.excerpt));
  for(const section of ordered)section.bullets.sort((a,b)=>priority.indexOf(a.kind)-priority.indexOf(b.kind));
  const document=()=>header.concat(ordered.filter(s=>s.selected.length).map(s=>sectionMarkdown(s,photos))).join('\n\n');

  // Allocate one fact per topic before adding detail. Measure complete Markdown
  // blocks so the cut never splits a paragraph, quotation or inline link.
  const depth=Math.max(...ordered.map(s=>s.bullets.length));
  for(let i=0;i<depth;i++){
    for(const section of ordered){
      const bullet=section.bullets[i];
      if(!bullet)continue;
      section.selected.push(bullet);
      if(Buffer.byteLength(document(),'utf8')+reserveBytes>maxBytes)section.selected.pop();
    }
  }
  for(const section of ordered){
    for(const {id,fact,parent} of section.selected)published.push(parent?{id,fact,parent}:{id,fact});
  }
  return document();
}
