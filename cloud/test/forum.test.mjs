// All IDs, names and messages are synthetic test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {handleUpdate} from '../lib/bot.mjs';
import {cipher} from '../lib/base.mjs';
import {refreshForums,parseThread} from '../lib/forum.mjs';
import {workerAction} from '../lib/queue.mjs';
import {seedMessages} from './messages-fixture.mjs';

test('owner can point to a quiet topic by ID or a link for the same forum',()=>{
  const gid='-1000000000321';
  for(const text of ['15','https://t.me/c/321/15','https://t.me/c/321/15/900','https://t.me/c/321/900?thread=15'])assert.equal(parseThread(text,gid),15);
  for(const text of ['1','-15','https://t.me/c/999/15','https://other.example/c/321/15'])assert.equal(parseThread(text,gid),null);
});

test('upgrade preserves history with colliding message IDs, opt-outs and General or selected topic delivery',async()=>{
  const pg=await PGlite.create();
  try{
    await pg.exec(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
    await pg.exec(await readFile(new URL('../late-art.sql',import.meta.url),'utf8'));
    const c=cipher(Buffer.alloc(32,2).toString('base64')),owner='11',old='-321',newId='-1000000000321';
    const db=fn=>pg.transaction(tx=>fn(async(s,p=[])=>(await tx.query(s,p)).rows));
    let t=1700000000,seq=0;
    await pg.query('INSERT INTO groups(id,title,selected,member,active,cursor_at,next_at) VALUES($1,$2,true,true,true,$3,$4)',[old,c.seal('group:'+old,'Тест'),t-10,t+10]);
    await pg.query('INSERT INTO author_exclusions VALUES($1,$2)',[old,'99']);
    const update=u=>db(q=>handleUpdate(q,{update_id:++seq,...u},{owner,t,c}));
    const realChat={id:Number(newId),type:'supergroup',is_forum:true};
    const msg=(chat,message_id,rest)=>update({message:{from:{id:22,first_name:'Анна'},date:t,chat,message_id,...rest}});
    const press=async(op,arg)=>{
      const [{generation}]=await db(q=>q('SELECT generation FROM groups WHERE id=$1',[old]));
      return update({callback_query:{from:{id:11},message:{chat:{type:'private',id:11}},data:[op,old,generation,arg].join(':')}});
    };
    await msg({id:Number(old),type:'group'},4,{text:'Старый зал'});
    const directory=async(_,args)=>{
      if(String(args.chat_id)===old)throw Object.assign(Error(),{migrate:Number(newId)});
      return realChat;
    };
    await refreshForums(db,c,t,'555',directory,true);
    await msg(realChat,1,{migrate_from_chat_id:Number(old)});
    await msg(realChat,4,{text:'Новый зал'});
    await msg(realChat,15,{is_topic_message:true,message_thread_id:15,forum_topic_created:{name:'Афиша'}});
    const rename=await msg(realChat,17,{new_chat_title:'Предыдущее имя',sender_chat:realChat});
    assert.deepEqual(rename,{refreshChat:newId});
    const liveDirectory=async(method,args)=>{
      assert.equal(String(args.chat_id),newId);
      return method==='getChat'?{...realChat,title:'Новое имя группы'}:{status:'member'};
    };
    const liveTitles=await refreshForums(db,c,t,'555',liveDirectory,true,rename.refreshChat);
    assert.equal(liveTitles.get(old),'Новое имя группы');
    const [renamed]=await db(q=>q('SELECT title,active,member,forum,dest,dest_thread,cursor_at,next_at FROM groups WHERE id=$1',[old]));
    assert.equal(c.read('group:'+old,renamed.title),'Новое имя группы');
    assert(renamed.active&&renamed.member&&renamed.forum);
    assert.equal(renamed.dest,'group');assert.equal(renamed.dest_thread,null);
    assert.equal(Number(renamed.cursor_at),t-10);assert.equal(Number(renamed.next_at),t+10);
    assert.equal((await update({callback_query:{from:{id:11},message:{chat:{type:'private',id:11}},data:'list'}}))
      .reply_markup.inline_keyboard[0][0].text,'Новое имя группы');
    await refreshForums(db,c,t,'555',liveDirectory,true,rename.refreshChat);
    assert.equal((await db(q=>q('SELECT title FROM groups WHERE id=$1',[old])))[0].title,renamed.title);
    await msg(realChat,16,{text:'Исключён',from:{id:99,first_name:'Ник'}});
    assert.deepEqual((await db(q=>q('SELECT mid FROM messages ORDER BY mid'))).map(r=>r.mid),[-4,4]);
    let menu=await press('deliver','group');
    assert.deepEqual(menu.reply_markup.inline_keyboard.flat().map(b=>b.text),['Общая тема','Афиша','Указать другую ветку','Назад']);
    assert.match((await press('thread','0')).text,/Доставка: Общая тема/);
    const sent=[];
    const work=input=>workerAction(input,{db,c,t,owner,send:async(_,body)=>{sent.push(body);return {message_id:91};}});
    await seedMessages(pg,c,old,'22',t+1,49,newId);
    t+=10;const job=await work({op:'claim'});
    assert.equal(job.messages.length,51);
    assert.deepEqual(job.messages.slice(0,2).map(m=>[m.id,m.text]),[[-4,'Старый зал'],[4,'Новый зал']]);
    const items=job.messages.slice(0,2).map(m=>({id:m.id,kind:'topic',text:m.text,quote:m.text,topic:'Зал'}));
    assert.equal((await work({op:'finish',id:job.id,lease:job.lease,items})).status,'sent');
    assert.equal(sent[0].chat_id,newId);assert(!Object.hasOwn(sent[0],'message_thread_id'));
    assert.equal((sent[0].rich_message.markdown.match(/t\.me\/c\/321\/4/g)||[]).length,1);
    await msg(realChat,30,{text:'Репетиция'});await press('thread','15');
    await seedMessages(pg,c,old,'22',t,50,newId);
    await pg.query('INSERT INTO jobs(id,gid,a,b,expires,manual) VALUES($1,$2,$3,$4,$5,true)',['manual',old,t-60,t+1,t+5000]);
    const second=await work({op:'claim'});
    assert.equal(second.messages[0].id,30);
    assert.equal(second.messages.length,51);
    assert.equal((await work({op:'finish',id:second.id,lease:second.lease,items:[{id:30,kind:'topic',text:'Репетиция',quote:'Репетиция',topic:'Зал'}]})).status,'sent');
    assert.equal(sent[1].message_thread_id,15);
    assert.match(sent[1].rich_message.markdown,/^# Итоги доступной части переписки/);
    await msg(realChat,35,{is_topic_message:true,message_thread_id:15,forum_topic_closed:{}});
    await msg(realChat,32,{is_topic_message:true,message_thread_id:15,forum_topic_reopened:{}});
    assert(!(await press('deliver','group')).reply_markup.inline_keyboard.flat().some(b=>b.text==='Афиша'));
  }finally{await pg.close();}
});
