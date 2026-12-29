// All IDs, names and messages are synthetic test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.BOT_LANGUAGE='ru';
const {render,memeSection}=await import('../lib/digest-format.mjs');
const {jobNote}=await import('../lib/i18n.mjs');

const item=(id,kind,topic,text,quote='цитата')=>({id,kind,topic,text,quote});

test('Russian meme headings use the selected installation language',()=>{
  assert.equal(memeSection([{line:'Часы'}],false,true),'# Мемы дня\n\n<p>Часы</p>');
  assert.equal(memeSection([{line:'Часы'}],false),'<h2>Мемы дня</h2>\n\n<p>Часы</p>');
});

test('Russian job notes preserve stored status markers without grammatical errors',()=>{
  assert.equal(jobNote('Меньше 51 сообщений'),'Сообщений меньше 51');
  assert.equal(jobNote('Лимит модели. Попытки исчерпаны'),'Лимит модели. Попытки исчерпаны');
});

function sample(items,group='-100777',partial=false){
  const messages=items.map(x=>({id:x.id,text:'из переписки: '+x.quote}));
  const published=[];
  const text=render(items,messages,group,1795330800,1795359600,'Europe/Moscow',partial,published);
  return {text,published};
}

test('rich document has a title, period and ordered facts, with source IDs kept internally',()=>{
  const x=sample([item(12,'action','Съёмка','Ира заберёт камеру.'),item(11,'topic','Кинопоказ','Большой зал.'),
    item(10,'decision','съемка','🎬 Снимаем в субботу.'),item(13,'question','Кинопоказ','Когда открываются двери?')]);
  assert.match(x.text,/^# Итоги переписки\n\n<h2>Съёмка<\/h2>/);
  assert(x.text.includes('<p>🎬 Снимаем в субботу.</p>'));
  assert(x.text.indexOf('Снимаем в субботу')<x.text.indexOf('Ира заберёт'));
  assert(x.text.indexOf('Ира заберёт')<x.text.indexOf('<h2>Кинопоказ'));
  assert(!x.text.includes('№'));assert(!x.text.includes('t.me/'));
  assert.deepEqual(x.published.map(b=>b.id),[10,12,11,13]);
  assert(!x.text.includes('<details>'));
});

test('decisions, context and questions remain readable paragraphs',()=>{
  const x=sample([item(1,'topic','Сад','Два сорта яблонь'),item(2,'topic','Сад','Полив по утрам'),
    item(3,'topic','Сад','Саженцы у входа'),item(4,'action','Сад','Ира закажет грунт'),item(5,'question','Сад','Где сажаем?')]);
  const main=x.text;
  assert(main.includes('Два сорта яблонь'));assert(main.includes('Ира закажет грунт'));assert(main.includes('Где сажаем'));
  assert(main.includes('Полив по утрам'));assert(main.includes('Саженцы у входа'));
  assert.doesNotMatch(main,/<details|<li>|<b>|Следующий шаг/);assert.equal(x.published.length,5);
});

test('legacy fields, quotations, partial periods and markup characters stay readable',()=>{
  const quote='<b>два</b>\u2028# условия [черновик] *важно* | 5 $ &copy;';
  const x=sample([item(1,'extract','Посторонний заголовок','Пересказ',quote),
    item(2,'action',undefined,'Позвонить @contact (до 18:00)!')],'-82',true);
  assert(x.text.startsWith('# Итоги доступной части переписки'));
  assert(x.text.includes('<h2>Обсуждение</h2>'));assert(x.text.includes('## Выдержки из переписки'));
  assert(x.text.includes('<blockquote>&lt;b&gt;два&lt;/b&gt; # условия [черновик] *важно* | 5 $ &amp;copy;</blockquote>'));
  assert(!x.text.includes('Посторонний'));assert(!x.text.includes('Пересказ'));
  assert(!x.text.includes('https://'));assert(!x.text.includes('@contact'));
  assert(!x.text.includes('№'));assert(!x.text.includes('\\'));
  assert(x.published.every(b=>!b.fact.includes('№')&&!b.fact.includes('\\')));
});

test('no metadata in the digest; genuine dates, numbers and paths survive',()=>{
  const items=[item(48,'decision','Сценарий саммари','Вернётся завтра, в 19:00.'),
    item(44,'topic','Сценарий саммари','Заявка №27 (файл C:\\Docs).')];
  const messages=items.map(x=>({id:x.id,text:x.quote}));
  const start=Date.parse('2026-11-22T16:59:00+03:00')/1000,end=Date.parse('2026-11-22T19:00:00+03:00')/1000;
  for(const gid of ['-100777','-82']){
    const text=render(items,messages,gid,start,end,'Europe/Moscow',false);
    assert(!text.includes('16:59'));assert(!text.includes('МСК'));
    assert(text.includes('Вернётся завтра, в 19:00.</p>'));assert(text.includes('Заявка №27 (файл C:\\Docs).</p>'));
    assert.doesNotMatch(text,/№(?:44|48)\b|t\.me\/c\//);
  }
});

test('long digests keep later subjects and persist only complete published facts',()=>{
  const long=Array.from({length:39},(_,i)=>item(i+1,'action','Большая тема','Ж'.repeat(417)+'**'));
  const last=item(40,'decision','Соседний проект','Выбрали дату.');
  const x=sample([...long,last]);
  assert(Buffer.byteLength(x.text)<=32768);assert(x.published.length<40);assert(x.published.some(b=>b.id===40));
  assert(x.text.includes('<h2>Соседний проект</h2>'));assert.equal([...x.text.matchAll(/<p>/g)].length,x.published.length);
  const bad=item(34,'action','Тема','Действие');
  assert.throws(()=>render([bad],[{id:34,text:'другая реплика'}],'-1',0,1,'UTC',false),/evidence/);
});

test('forum links, exact attributed quotation, visual evidence and old rollups',()=>{
  const rows=[{id:7,name:'Ира',text:'Когда открываем зал?',thread:3},
    {id:9,name:'Оля <3',text:'Давайте после обеда, до обеда там занятия.',reply:7,thread:3},
    {id:10,name:'Ира',text:'',media:'photo'},
    {id:11,name:'Из опубликованного саммари',text:'Решили открыть зал',prior:true}];
  const items=[{...item(9,'decision','Открытие зала','Зал предложили открыть после обеда.','до обеда там занятия'),show_quote:true},
    {...item(10,'visual','Состояние зала','В зале стоят коробки.',''),anchor:'стоят коробки'},
    {...item(11,'extract','Открытие зала','Решили открыть зал','открыть зал'),show_quote:true}];
  const out=render(items,rows,'-1000000000777',0,100,'UTC',false);
  assert.match(out,/<blockquote>«<a href="https:\/\/t.me\/c\/777\/3\/9">до обеда там занятия<\/a>»<\/blockquote>/);
  assert.doesNotMatch(out,/К сообщению|На что ответили|Оля|<i>|МСК/);
  assert.match(out,/В зале <a href="https:\/\/t.me\/c\/777\/10">стоят коробки<\/a>\./);
  assert.equal((out.match(/<blockquote>/g)||[]).length,1);
  const basic=render(items,rows,'-777',0,100,'UTC',false);
  assert.equal(out.replace(/<\/?a(?: href="[^"]*")?>/g,''),basic);
  assert.throws(()=>render([item(11,'visual','Зал','Догадка','')],rows,'-15',0,100,'UTC',false),/evidence/);
});
