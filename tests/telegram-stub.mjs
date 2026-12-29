// The disposable Compose smoke test never calls Telegram or a model.
import {setTimeout as delay} from 'node:timers/promises';
const localFetch=globalThis.fetch;
globalThis.fetch=async (url,options)=>{
  if(String(url).startsWith('http://127.0.0.1:')) return localFetch(url,options);
  const method=new URL(url).pathname.split('/').pop();
  let result;
  if(method==='getMe')result={id:12345,is_bot:true};
  else if(method==='getWebhookInfo')result={url:''};
  else if(method==='getUpdates'){await delay(500);result=[];}
  else throw Error('unexpected_network_call');
  return Response.json({ok:true,result});
};
