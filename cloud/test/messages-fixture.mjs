// All IDs, names and messages are synthetic test fixtures.
export async function seedMessages(pg,c,gid,uid,ts,count,source=gid,first=1000){
  const rows=Array.from({length:count},(_,i)=>{
    const mid=first+i;
    return {mid,body:c.seal(source+':'+mid,{name:'Участник',text:'Фоновая реплика'})};
  });
  await pg.query("INSERT INTO messages(gid,mid,uid,ts,edited,seq,body,expires) SELECT $1,mid,$2,$3,$3,mid,body,$4 FROM jsonb_to_recordset($5::text::jsonb) AS v(mid int,body text)",
    [gid,uid,ts,ts+8*86400,JSON.stringify(rows)]);
}
