import {readFile} from 'node:fs/promises';
import postgres from 'postgres';

const source = name => readFile(new URL('../' + name, import.meta.url), 'utf8');

/** One connection per process. All changes to the queue and poll cursor share
 * the same transaction lock, even during overlapping container restarts. */
export async function openDatabase({password}) {
  const port = Number(process.env.DB_PORT || 5432);
  if (!password || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('database_setup');
  }
  const sql = postgres({
    host: process.env.DB_HOST || 'db', port, username:'digest', database:'digest',
    password, ssl:false, max:1, prepare:false, connect_timeout:8, idle_timeout:20,
    onnotice:()=>{}, connection:{application_name:'digest'}
  });
  const close = () => sql.end({timeout:5});
  const db = run => sql.begin(async tx => {
    await tx.unsafe('SELECT id FROM digest_lock WHERE id=1 FOR UPDATE');
    return run((query, params=[]) => tx.unsafe(query, params));
  });
  try {
    const [schema, artwork, retention] = await Promise.all([
      source('schema.sql'), source('late-art.sql'), source('retention.sql')
    ]);
    await sql.begin(async tx => {
      // Coordinate idempotent migrations even before digest_lock exists.
      await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext('digest-schema'))");
      await tx.unsafe(schema).simple();
      await tx.unsafe(artwork).simple();
    });
    const cleanup = () => db(q => q(retention).simple());
    return {db, close, cleanup};
  } catch (error) {
    await close();
    throw error;
  }
}
