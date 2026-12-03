import {composeFesReply,sendVenueReply} from './grand-fes-line.js';

export const GRAND_FES_RECEIPT_QUEUE = 'prospect-grand-fes-receipts';
const confirmation = /^(【スタッフテスト】)?GRAND FES 2027 申込を送信します\n照合番号 ([a-f0-9]{32})$/;

export function grandFesKeyword(route,events) {
  if(!Array.isArray(events) || events.length!==1) return null;
  const [e]=events;
  const text=e?.message?.text,eventId=e?.webhookEventId || e?.message?.id;
  if(typeof text!=='string') return null;
  const legacy=/^(【スタッフテスト】)?GRAND FES 2027 申込控えを受け取る\n((?:TEST-)?GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4}))$/.exec(text);
  if(legacy && Boolean(legacy[1])!==legacy[2].startsWith('TEST-')) return null;
  const named=/^グランドフェス(テスト)?控え(?: ((?:TEST-)?GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})))?$/.exec(text);
  if(named?.[2] && Boolean(named[1])!==named[2].startsWith('TEST-')) return null;
  if(e?.type!=='message' || e.source?.type!=='user' || !/^U[\da-f]{32}$/i.test(e.source.userId) ||
     e.message?.type!=='text' || (!legacy && !named) ||
     !Number.isSafeInteger(e.timestamp) || e.timestamp<=0 || !/^[a-zA-Z0-9_-]{1,128}$/.test(eventId||'')) return null;
  const parsed=legacy||named;
  return {kind:'keyword',route,user:e.source.userId,eventId,at:e.timestamp,test:Boolean(parsed[1]),...(parsed[2]?{id:parsed[2]}:{}),
    ...(typeof e.replyToken==='string' && e.replyToken.length<=256 ? {replyToken:e.replyToken}: {})};
}

// Only verified, single-confirmation envelopes take the batch path.
// Mixed envelopes still pass through the original dispatcher in order.
export function grandFesConfirmation(item, routes) {
  if (item?.v === 2 && item.kind === 'grand_fes_confirm' && /^U[\da-f]{32}$/i.test(item.user) &&
      /^[a-f0-9]{32}$/.test(item.code) && Number.isSafeInteger(item.at) && item.at > 0 &&
      typeof item.test === 'boolean' && typeof item.expectVenueChat === 'boolean') {
    return {route:null,user:item.user,code:item.code,at:item.at,test:item.test,expectVenueChat:item.expectVenueChat};
  }
  if (item?.v !== 1 || !Object.hasOwn(routes, item.route) || typeof item.body !== 'string') return null;
  let events;
  try { events = JSON.parse(item.body).events; } catch { return null; }
  if (!Array.isArray(events) || events.length !== 1) return null;
  const [event] = events;
  if (event?.type !== 'message' || event.message?.type !== 'text' || event.source?.type !== 'user' ||
      !/^U[\da-f]{32}$/i.test(event.source.userId) || !Number.isSafeInteger(event.timestamp) || event.timestamp <= 0) return null;
  const match = confirmation.exec(event.message.text);
  return match ? {route:item.route, user:event.source.userId, at:event.timestamp, code:match[2], test:Boolean(match[1])} : null;
}

async function batchCall(env, forward, source, entries) {
  // The GAS gateway needs an active transport route, even for a venue-independent
  // confirmation. Only the per-entry signed route is used for venue attribution.
  const result = await forward(env, entries[0].route || 'a/saitama-shibakawa', JSON.stringify({source,entries}), 1);
  if (!result?.ok || !Array.isArray(result.receipts)) throw new Error('fes_batch_unconfirmed');
  return result;
}

function retry(message) {
  message.retry({delaySeconds:Math.min(300, 2 ** Math.min(message.attempts, 9))});
}

function log(stage,result,messages,started) {
  const earliest=Math.min(...messages.map(m=>new Date(m.timestamp||started).getTime()));
  console[result==='retry'?'warn':'log'](JSON.stringify({event:'grand_fes_'+stage,result,count:messages.length,
    ms:Date.now()-started,waitMs:Math.max(0,started-earliest),attempts:Math.max(0,...messages.map(m=>m.attempts||1))}));
}

export async function commitGrandFesBatch(confirmed, env, forward,ctx) {
  const started=Date.now(),messages=confirmed.map(c=>c.message);
  try {
    const results=await commitSignedFesEntries(confirmed.map(c=>c.entry),env,forward,ctx);
    const outcomes=new Map();
    for(const {message,entry} of confirmed) {
      const state=results ? results.find(r=>r.code===entry.code)?.state || 'retry' : 'processed';
      if(state==='retry') retry(message); else message.ack();
      if(!outcomes.has(state)) outcomes.set(state,[]);
      outcomes.get(state).push(message);
    }
    for(const [state,group] of outcomes) log('legacy_ledger',state,group,started);
  } catch {
    log('legacy_ledger','retry',messages,started);
    confirmed.forEach(({message}) => retry(message));
  }
}

export async function commitSignedFesEntries(entries,env,forward,ctx) {
  const {results}=await batchCall(env,forward,'grand_fes_confirm_batch',entries);
  if(ctx && results){
    const {syncLegacyFesIndex}=await import('./grand-fes-intake.js');
    await syncLegacyFesIndex(ctx,entries.map(entry=>({entry})),results);
  }
  return results;
}

function storeFor(ctx,test) {
  return ctx?.exports?.GrandFesIntake?.getByName('grand-fes-2027:'+(test?'rehearsal':'live'),{locationHint:'apac'});
}

export function validKeywordJob(q,routes) {
  return q?.kind==='keyword' && Object.hasOwn(routes,q.route) && /^U[\da-f]{32}$/i.test(q.user) &&
    typeof q.test==='boolean' && /^[\w-]{1,128}$/.test(q.eventId||'') && Number.isSafeInteger(q.at) && q.at>0 &&
    typeof q.replyToken==='string' && q.replyToken.length>0 && q.replyToken.length<=256 &&
    (!q.id || (q.test?/^TEST-GF27-\d{3}$/:/^GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})$/).test(q.id));
}

async function eventKey(q) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode([q.route,q.user,q.eventId].join('\n')));
  const hex=Array.from(new Uint8Array(digest).slice(0,16),b=>b.toString(16).padStart(2,'0')).join('');
  return 'reply:'+hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20);
}
function usableNow(q) {const age=Date.now()-q.at;return age>=0 && age<50000;}
const MAX_KEYWORD_ATTEMPTS=5;

async function handleKeyword(message,env,routes,forward,tokens,ctx) {
  const q=message.body,store=storeFor(ctx,q.test),started=Date.now(),key=await eventKey(q);
  const finish=state=>{message.ack();log('keyword',state,[message],started);};
  let claimed=false;
  try {
    const previous=await store.receiptCheckpoint(key);
    if(previous==='done'||previous==='closed') {finish('already_handled');return;}
    if(previous==='sent') return {eventKey:key,message,test:q.test};
    if(!usableNow(q)) {finish('reply_expired');return;}
    const data=await store.cachedReceipts(q.user,q.route,q.id,q.test) ??
      await forward(env,q.route,JSON.stringify({source:'grand_fes_requested_receipts',transport:'reply-only',
        user:q.user,eventId:q.eventId,test:q.test,at:q.at,...(q.id?{receiptId:q.id}:{})}),1);
    if(!data?.ok) throw Error('fes_keyword_read');
    if(data.transport!=='reply-only'||data.venueVerified!==true||!Array.isArray(data.receipts)) {finish('reply_lookup_unavailable');return;}
    const receipts=q.id?data.receipts.filter(r=>r.id===q.id):data.receipts;
    if(receipts.some(r=>r.to!==q.user||r.route!==q.route||r.id.startsWith('TEST-')!==q.test||
      typeof r.ledgerKey!=='string'||typeof r.ledgerRoute!=='string'||typeof r.text!=='string')) {finish('receipt_mismatch');return;}
    if(!receipts.length) {
      if(data.pending||['pending','review'].includes((await store.state(q.user,undefined,q.test)).state)) throw Error('fes_delivery_pending');
      finish('no_receipt');return;
    }
    const {included}=composeFesReply(receipts);
    if(!included.length) {finish('reply_too_long');return;}
    const marks=included.map(r=>({id:r.id,route:r.ledgerRoute,retryKey:r.ledgerKey,transport:'reply-only'}));
    const tokenHash=await eventKey({...q,eventId:q.replyToken});
    const claim=await store.claimKeyword(key,tokenHash,marks);
    if(claim==='sent') return {eventKey:key,message,test:q.test};
    if(claim==='busy') throw Error('fes_reply_busy');
    if(claim!=='claimed') {finish('already_handled');return;}
    claimed=true;
    const response=await sendVenueReply(q,receipts,env,routes,tokens);
    if(!response.ok) {
      if(response.status===429||response.status>=500) throw Error('fes_reply_transient');
      await store.finishKeyword(key,'closed');finish('reply_unavailable');return;
    }
    await store.finishKeyword(key,'sent');
    return {eventKey:key,message,test:q.test};
  } catch {
    if(claimed) await store.finishKeyword(key,'retry');
    if(message.attempts>=MAX_KEYWORD_ATTEMPTS||!usableNow(q)) {finish('reply_unavailable');return;}
    log('keyword','retry',[message],started);
    message.retry({delaySeconds:Math.min(4,2**Math.min(message.attempts-1,2))});
  }
}

export async function deliverGrandFesBatch(messages,env,routes,forward,ctx) {
  const tokens=new Map();
  const jobs=await Promise.allSettled(messages.map(message=>{
    if(validKeywordJob(message.body,routes)) return handleKeyword(message,env,routes,forward,tokens,ctx);
    message.ack();
  }));
  const groups=new Map();
  for(const [i,result] of jobs.entries()) {
    if(result.status==='rejected') {
      const m=messages[i];if(m.attempts>=MAX_KEYWORD_ATTEMPTS) m.ack();else m.retry({delaySeconds:2});
      continue;
    }
    const item=result.value;
    if(!item) continue;
    if(!groups.has(item.test)) groups.set(item.test,[]);
    groups.get(item.test).push(item);
  }
  await Promise.all([...groups].map(async ([test,items])=>{
    try {
      await storeFor(ctx,test).queueSentMarks(items.map(item=>({eventKey:item.eventKey})));
      for(const item of items) item.message.ack();
    } catch {
      // Each successful reply already has a durable mark. The intake alarm also recovers this hand-off.
      for(const {message} of items) {
        if(message.attempts>=MAX_KEYWORD_ATTEMPTS) message.ack();else message.retry({delaySeconds:2});
      }
    }
  }));
}
