import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';

process.env.BOT_LANGUAGE = 'en';
const {cipher} = await import('../lib/base.mjs');
const {handleUpdate} = await import('../lib/bot.mjs');
const {prepareNotice} = await import('../lib/guard.mjs');
const {ui, jobNote} = await import('../lib/i18n.mjs');

test('English installation translates controls, status, forum and retry notices',async () => {
  const c = cipher(randomBytes(32).toString('base64'));
  const t = 20 * 86400;
  const pg = await PGlite.create();
  const setup = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
  try {
    await pg.exec(await setup('schema.sql'));
    await pg.exec(await setup('late-art.sql'));
    let update_id = 1;
    const q = async (s,p=[]) => (await pg.query(s,p)).rows;
    const from = {id:11}, chat = {type:'private', id:11};
    const run = async update => {
      const response = await handleUpdate(q, {update_id:update_id++, ...update}, {owner:'11', c, t});
      assert.doesNotMatch(JSON.stringify(response),/[а-яё]/i);
      return response;
    };
    const press = data => run({callback_query:{data, from, message:{chat}}});
    const buttons = r => r.reply_markup.inline_keyboard.flat();
    const start = await run({message:{chat, from, text:'/start'}});
    assert.equal(buttons(start)[0].text,'My groups');
    assert.equal(buttons(start)[0].callback_data,'list');
    assert.equal((await press('add')).reply_markup.keyboard[0][0].text,'Choose group');
    await q("INSERT INTO groups(id,title,selected,member,active,forum,next_at) VALUES('-1',$1,true,true,true,true,$2)",
      [c.seal('group:-1','Example'),t+1000]);
    await q("INSERT INTO jobs(id,gid,a,b,state,note,expires) VALUES('test','-1',0,1,'unknown',$1,$2)",
      ['Проверьте историю Telegram',t+100]);
    const card = await press('show:-1:0');
    assert(buttons(card).some(b=>b.text==='Retry delivery…'));
    assert(buttons(card).some(b=>b.text.includes('Newspaper satire')));
    assert.match((await press('stats')).text,/Check the chat history in Telegram/);
    assert.match((await press('retry:-1:0')).text,/MSK may already be there/);
    for (const action of ['list','styles:-1:0','topics:-1:0:0','allow:-1:0','dest:-1:0','ondemand:-1:0','digest_later']) {
      await press(action);
    }
    const notices = [];
    await prepareNotice(q, notices, t, {id:'test', gid:'-1', b:t}, 'unknown');
    assert.match(notices[0].text, /Telegram did not confirm delivery/);
    assert.doesNotMatch(JSON.stringify(notices), /[а-яё]/i);
    assert.doesNotMatch(JSON.stringify(ui), /[а-яё]/i);
    assert.equal(jobNote('Меньше 51 сообщений'), 'Fewer than 51 messages');
    assert.equal(jobNote('Лимит модели. Попытки исчерпаны'), 'Model quota reached. Retry limit reached');
  } finally {
    await pg.close();
  }
});
