import crypto from 'node:crypto';
import {readFileSync} from 'node:fs';
import { Temporal } from '@js-temporal/polyfill';

export const DAY = 86400;
export const now = () => Math.floor(Date.now()/1000);
export const nonce = () => crypto.randomUUID();
export const hash = value => crypto.createHash('sha256').update(value).digest('hex');
export function match(secret, actual) {
  return typeof secret === 'string' && secret.length >= 24 && typeof actual === 'string' &&
    crypto.timingSafeEqual(Buffer.from(hash(secret)), Buffer.from(hash(actual)));
}
export function nextBoundary(after, clock, zone) {
  const local = Temporal.Instant.fromEpochMilliseconds(after*1000).toZonedDateTimeISO(zone);
  function at(date) {
    const intended = date.toPlainDateTime(Temporal.PlainTime.from(clock));
    let resolved = intended.toZonedDateTime(zone, {disambiguation:'compatible'});
    // A skipped wall-clock minute maps to the very first valid minute after the gap.
    if (!resolved.toPlainDateTime().equals(intended)) {
      while (resolved.subtract({minutes:1}).toPlainDateTime().since(intended).sign >= 0) resolved=resolved.subtract({minutes:1});
    }
    return resolved.epochMilliseconds/1000;
  }
  const today = local.toPlainDate();
  return at(today)>after ? at(today) : at(today.add({days:1}));
}
export function cipher(key64) {
  const key=Buffer.from(key64||'', 'base64');
  if(key.length!==32) throw Error('Missing encryption key');
  return {
    seal(ctx, obj) {
      const iv=crypto.randomBytes(12), enc=crypto.createCipheriv('aes-256-gcm',key,iv);
      enc.setAAD(Buffer.from(ctx));
      const body=Buffer.concat([enc.update(JSON.stringify(obj),'utf8'),enc.final()]);
      return Buffer.concat([iv,enc.getAuthTag(),body]).toString('base64');
    },
    read(ctx, blob) {
      const data=Buffer.from(blob,'base64'), dec=crypto.createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      dec.setAAD(Buffer.from(ctx)); dec.setAuthTag(data.subarray(12,28));
      return JSON.parse(Buffer.concat([dec.update(data.subarray(28)),dec.final()]).toString());
    }
  };
}
export function keyboard(rows) {return {inline_keyboard:rows.map(row=>row.map(([text,callback_data])=>({text,callback_data})))};}
let cachedToken;
function botToken(){
  // A rotated secret must never silently switch a running database to a different bot.
  cachedToken ??= readFileSync('/run/secrets/bot_token','utf8').trim();
  if(!/^[1-9]\d{0,15}:[A-Za-z0-9_-]{20,}$/.test(cachedToken))throw Error('Bot unavailable');
  return cachedToken;
}
export async function telegram(method, body, timeout=9500) {
  const token=botToken();
  const form=body instanceof FormData;
  const r=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',redirect:'error',
    ...(form?{body}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)}),signal:AbortSignal.timeout(timeout)});
  let data;
  try {data=await r.json();}
  catch(error) {
    // A proxy error does not prove that Telegram rejected the send.
    if(r.status>=500)throw Object.assign(Error('Upstream error'),{httpStatus:r.status});
    throw error;
  }
  if(data.ok)return data.result;
  const e=Error('Telegram refused request');e.code=data.error_code;e.retry=data.parameters?.retry_after;e.migrate=data.parameters?.migrate_to_chat_id;
  if(method==='editMessageText'&&data.error_code===400&&/^Bad Request: message is not modified\b/i.test(data.description||''))e.notModified=true;
  throw e;
}

export async function telegramImage(file){
  let meta;
  try{meta=await telegram('getFile',{file_id:file},5000);}
  catch(error){if(error.code===400||error.code===404)return {status:'unavailable'};throw error;}
  const path=meta.file_path;
  const limit=800000;
  if(typeof path!=='string'||!/^([\w-]+\/)+[\w-]+\.(jpe?g|png|webp)$/i.test(path)||meta.file_size>limit)return {status:'unavailable'};
  const response=await fetch('https://api.telegram.org/file/bot'+botToken()+'/'+path,
    {redirect:'error',signal:AbortSignal.timeout(6000)});
  if(response.status===404)return {status:'unavailable'};
  if(!response.ok)throw Error('Media temporarily unavailable');
  const parts=[];let bytes=0;
  for await(const part of response.body){
    bytes+=part.length;if(bytes>limit)return {status:'unavailable'};
    parts.push(part);
  }
  return {status:'image',data:Buffer.concat(parts).toString('base64')};
}
