import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {cipher, now, telegram, telegramImage} from './lib/base.mjs';
import {openDatabase} from './lib/database.mjs';
import {bindInstallation, createServer, pollOnce, verifyBot} from './lib/runtime.mjs';

// Never log raw exceptions, API requests, SQL parameters or Telegram payloads.
const log = event => console.info(new Date().toISOString(), event);
const readSecret = async name => (await readFile('/run/secrets/' + name, 'utf8')).trim();
const stop = new AbortController();
let startup = 'invalid_secrets';

async function main() {
  const [owner, workerKey, dataKey, password] = await Promise.all(
    ['owner_id', 'worker_key', 'data_key', 'db_password'].map(readSecret)
  );
  if (!/^[1-9]\d{0,15}$/.test(owner) || !Number.isSafeInteger(Number(owner)) ||
      !/^[!-~]{32,512}$/.test(workerKey) || !password ||
      Buffer.from(dataKey, 'base64').toString('base64') !== dataKey) {
    throw Error('invalid_secrets');
  }
  const c = cipher(dataKey);
  startup = 'database_unavailable';
  const {db, cleanup, close} = await openDatabase({password});
  let server, maintenance;
  try {
    startup = 'telegram_unavailable';
    const botId = await verifyBot(telegram);
    startup = 'installation_mismatch';
    let lastPoll = now(), lastCleanup = 0;
    const ctx = {
      db, c, owner, workerKey, botId, send:telegram, fetchImage:telegramImage, log,
      onPoll:() => { lastPoll = now(); },
      healthy:() => now() - lastPoll < 120 && now() - lastCleanup < 180
    };
    await bindInstallation(ctx);
    startup = 'retention_failed';
    await cleanup();
    lastCleanup = now();
    let cleaning = false;
    maintenance = setInterval(async () => {
      if (cleaning) return;
      cleaning = true;
      try {
        await cleanup();
        lastCleanup = now();
      } catch {
        log('retention_failed');
      } finally {
        cleaning = false;
      }
    }, 60_000);
    startup = 'worker_listener_failed';
    server = createServer(ctx);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(8080, '0.0.0.0', resolve);
    });
    log('bot_ready');
    let backoff = 1;
    while (!stop.signal.aborted) {
      try {
        await pollOnce(ctx);
        backoff = 1;
      } catch (error) {
        if (error.code === 409 || error.code === 401) {
          startup = error.code === 409 ? 'poll_conflict' : 'telegram_auth_failed';
          throw error;
        }
        log('poll_retry');
        const delay = Math.max(backoff, Number(error.retry) || 0);
        await sleep(delay * 1000, null, {signal:stop.signal}).catch(()=>{});
        backoff = Math.min(60, backoff * 2);
      }
    }
  } finally {
    clearInterval(maintenance);
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await close();
  }
}

for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => stop.abort());
main().catch(error => {
  log(error?.message === 'webhook_active' ? 'webhook_active' : startup);
  process.exitCode = 1;
});
