import test from 'node:test';
import assert from 'node:assert/strict';

// Each test file has its own Node process. Choose the language before importing
// the same modules loaded by the production worker.
process.env.BOT_LANGUAGE='en';
const {memeCaption,memeSection,render}=await import('../lib/digest-format.mjs');

const source={id:1,text:'Встречаемся в субботу.',thread:8};
const item={id:1,kind:'decision',topic:'Saturday’s walk',text:'Meet on Saturday.',
  quote:'Встречаемся в субботу.',show_quote:true};
const gid='-1000000000888';

test('English headings preserve the artwork key and link the original-language evidence',()=>{
  const facts=[];
  const out=render([item],[source],gid,100,200,'UTC',false,facts,
    new Map([['Saturday’s walk','illustration1']]));
  assert.ok(out.startsWith('# Chat digest\n\n<h2>Saturday’s walk</h2>'));
  assert.ok(out.includes('<img src="tg://photo?id=illustration1"/>'));
  assert.ok(out.includes('<blockquote>“<a href="https://t.me/c/888/8/1">Встречаемся в субботу.</a>”</blockquote>'));
  assert.equal(facts[0].fact,'Saturday’s walk — Decision — Meet on Saturday.');
  assert.throws(()=>render([{...item,quote:'Meet on Saturday.'}],[source],gid,100,200,'UTC',false),/evidence/);
});

test('English fallback headings, date text, typography and validation',()=>{
  for(const topic of ['Decisions','Tasks','Questions','Discussion','Next steps','<img>','example.org']){
    const text=render([{...item,topic,show_quote:false,text:'Meet on 6 May at 09:00.'}],
      [source],'-88',0,1,'UTC',true);
    assert.equal(text,'# Partial chat digest\n\n<h2>Discussion</h2>\n\n<p>Meet on 6 May at 09:00.</p>');
  }
  for(const topic of ['What’s next?','A “quiet” opening!','Library reopens']){
    const text=render([{...item,topic}],[source],gid,0,1,'UTC',false);
    assert.ok(text.includes('<h2>'+topic+'</h2>'));
  }
  const excerpts=render([{...item,kind:'extract'}],[source],'-88',0,1,'UTC',false);
  assert.ok(excerpts.includes('## Chat excerpts\n\n<blockquote>Встречаемся в субботу.</blockquote>'));
});

test('English standalone and inline memes preserve source links and sanitize captions',()=>{
  const line=memeCaption('Goose & clock @untrusted https://example.org',source,gid);
  assert.equal(line,'<a href="https://t.me/c/888/8/1">Goose &amp; clock</a>');
  const slides=[{photo:'meme1',line}];
  assert.equal(memeSection(slides,false,true),'# Memes of the day\n\n<p>'+line+'</p>');
  assert.equal(memeSection(slides,true),'<h2>Memes of the day</h2>\n\n'+
    '<figure><img src="tg://photo?id=meme1"/><figcaption>'+line+'</figcaption></figure>');
});
