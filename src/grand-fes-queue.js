import {handleVenueLine,sendVenueReply} from './grand-fes-line.js';

export const GRAND_FES_RECEIPT_QUEUE = 'prospect-grand-fes-receipts';
const confirmation = /^(【スタッフテスト】)?GRAND FES 2027 申込を送信します\n照合番号 ([a-f0-9]{32})$/;

export function grandFesKeyword(route,events) {
  if(!Array.isArray(events) || events.length!==1) return null;
  const [e]=events;
  const text=e?.message?.text,eventId=e?.webhookEventId || e?.message?.id;
  if(e?.type!=='message' || e.source?.type!=='user' || !/^U[\da-f]{32}$/i.test(e.source.userId) ||
     e.message?.type!=='text' || !['グランドフェス控え','グランドフェステスト控え'].includes(text) ||
     !Number.isSafeInteger(e.timestamp) || e.timestamp<=0 || !/^[a-zA-Z0-9_-]{1,128}$/.test(eventId||'')) return null;
  return {kind:'keyword',route,user:e.source.userId,eventId,at:e.timestamp,test:text==='グランドフェステスト控え',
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
    const {receipts,results} = await batchCall(env, forward, 'grand_fes_confirm_batch', confirmed.map(c => c.entry));
    if(ctx && results) {
      const {syncLegacyFesIndex}=await import('./grand-fes-intake.js');
      await syncLegacyFesIndex(ctx,confirmed,results);
    }
    if (receipts.length) await env.GRAND_FES_RECEIPTS.sendBatch(receipts.map(({id,route}) => ({
      body:{id,route}, contentType:'json',
    })));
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

async function pushAndRemember(receipt,env,routes,tokens,store) {
  const previous=await store?.receiptCheckpoint(receipt.retryKey);
  if(previous==='sent' || previous==='monthly') return previous;
  const result=await handleVenueLine('send',receipt,env,routes,async()=>({...receipt,ok:true}),tokens);
  const outcome=result.ok?'sent':result.state==='monthly'?'monthly':null;
  if(outcome) await store?.receiptCheckpoint(receipt.retryKey,outcome);
  return outcome;
}

function storeFor(ctx,test) {
  return ctx?.exports?.GrandFesIntake?.getByName('grand-fes-2027:'+(test?'rehearsal':'live'),{locationHint:'apac'});
}

async function keywordReference(q) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(q.route+'\n'+q.eventId));
  return 'keyword-'+Array.from(new Uint8Array(digest).slice(0,16),b=>b.toString(16).padStart(2,'0')).join('');
}

async function handleKeyword(message,env,routes,forward,tokens,ctx) {
  const q=message.body,store=storeFor(ctx,q.test),started=Date.now();
  let receipts=[];
  try {
    if(!store) throw Error('fes_delivery_storage');
    const data=await forward(env,q.route,JSON.stringify({source:'grand_fes_requested_receipts',user:q.user,eventId:q.eventId,test:q.test,at:q.at}),1);
    if(!data?.ok) throw Error('fes_keyword_read');
    if(!Array.isArray(data.receipts)) {
      // The v60 gateway has no read-only keyword lookup. Replay the original verified semantics there.
      const fallback={events:[{type:'message',timestamp:q.at,webhookEventId:q.eventId,source:{type:'user',userId:q.user},
        message:{type:'text',text:q.test?'グランドフェステスト控え':'グランドフェス控え'}}]};
      const legacy=await forward(env,q.route,JSON.stringify(fallback),1);
      if(!legacy?.ok) throw Error('fes_keyword_legacy');
      message.ack();return;
    }
    receipts=data.receipts;
    if(receipts.some(r=>r.to!==q.user || r.route!==q.route || typeof r.ledgerKey!=='string' || typeof r.ledgerRoute!=='string')) throw Error('fes_keyword_mismatch');
    if(started-q.at<120000 && (data.pending || ['pending','review'].includes((await store.state(q.user,undefined,q.test)).state))) throw Error('fes_delivery_pending');
    // A reply token can be spent once, with at most five text messages. A stored result also covers LINE redelivery.
    const group=receipts.slice(0,5);
    const replyKey=group.length && 'reply:'+group[0].retryKey;
    let reply=replyKey && await store.receiptCheckpoint(replyKey);
    if(group.length && reply!=='sent' && reply!=='push') {
      const withinWindow=q.replyToken && Date.now()>=q.at && Date.now()-q.at<50000;
      if(withinWindow) {
        for(const r of group) await store.receiptCheckpoint(r.retryKey,'replying');
        await store.receiptCheckpoint(replyKey,'replying');
        const res=await sendVenueReply(q,group,env,routes,tokens);
        if(res.ok) reply='sent';
        else if(reply==='replying') throw Error('fes_reply_uncertain');
        else reply='push';
      } else if(reply==='replying') throw Error('fes_reply_uncertain');
      else reply='push';
      await store.receiptCheckpoint(replyKey,reply);
    }
    for(let i=0;i<receipts.length;i++) {
      const r=receipts[i];
      // A later ledger read may now include another sibling. Only the records actually put into
      // the submitted LINE reply can inherit its successful result.
      if(i<group.length && reply==='sent' && await store.receiptCheckpoint(r.retryKey)==='replying') {
        await store.receiptCheckpoint(r.retryKey,'sent');
      }
      const outcome=await pushAndRemember(r,env,routes,tokens,store);
      if(!outcome) throw Error('fes_push_retry');
      if(outcome==='monthly') {
        await store.deliveryMetric(r.id,'monthly');
        log('receipt_delivery','monthly_limit',[message],started);
      }
      const entry={id:r.id,route:r.ledgerRoute,retryKey:r.ledgerKey,...(outcome==='monthly'?{monthly:true,requested:true}:{})};
      const marked=await batchCall(env,forward,outcome==='monthly'?'grand_fes_receipts_hold':'grand_fes_receipts_mark',[entry]);
      if(!marked.receipts.some(e=>e.id===r.id)) throw Error('fes_mark_retry');
      if(outcome==='sent') await store.deliveryMetric(r.id,'complete');
    }
    if(message.attempts>=20) await store.deliveryMetric(await keywordReference(q),'complete');
    message.ack();log('keyword','complete',[message],started);
  } catch {
    if(message.attempts>=20) await store?.deliveryMetric(await keywordReference(q),'retry20');
    log('keyword','retry',[message],started);retry(message);
  }
}

export async function deliverGrandFesBatch(messages, env, routes, forward,ctx) {
  const tokens=new Map(),started=Date.now();
  for(const message of messages) {
    if(message.body?.kind==='keyword' && Object.hasOwn(routes,message.body.route)) await handleKeyword(message,env,routes,forward,tokens,ctx);
  }
  const items = messages.filter(m => /^(?:TEST-)?GF27-\d{3}$/.test(m.body?.id) && Object.hasOwn(routes, m.body.route));
  if (!items.length) return;
  const complete = new Set();
  try {
    const entries = items.map(({body}) => body);
    const {receipts} = await batchCall(env, forward, 'grand_fes_receipts_read', entries);
    const mark = [];
    // Queue storage contains only an ID and venue. Fetch the recipient and content
    // from the committed ledger, and reuse its LINE retry key after any interruption.
    const unique = new Map(receipts.map(r => [r.id, r]));
    await Promise.allSettled([...unique.values()].map(async receipt => {
      if (!entries.some(e => e.id === receipt.id && e.route === receipt.route)) return;
      const store=storeFor(ctx,receipt.id.startsWith('TEST-'));
      if(receipt.sent || receipt.monthly) {complete.add(receipt.id);return;}
      const result=await pushAndRemember(receipt,env,routes,tokens,store);
      if(result==='monthly') {
        await store?.deliveryMetric(receipt.id,'monthly');
        log('receipt_delivery','monthly_limit',items.filter(m=>m.body.id===receipt.id),started);
      }
      if(result) mark.push({id:receipt.id,route:receipt.route,retryKey:receipt.retryKey,...(result==='monthly'?{monthly:true}:{})});
    }));
    for(const monthly of [false,true]) {
      const group=mark.filter(r=>Boolean(r.monthly)===monthly);
      if(group.length) {
        // Older GAS treats all "mark" requests as delivered. A distinct action keeps a
        // monthly rejection pending during a version transition, without calling LINE again.
        const source=monthly?'grand_fes_receipts_hold':'grand_fes_receipts_mark';
        const {receipts:marked}=await batchCall(env,forward,source,group);
        marked.forEach(r=>complete.add(r.id));
      }
    }
  } catch {
    log('receipt_batch','retry',items,started);
  } finally {
    for (const message of items) {
      const id=message.body.id,store=storeFor(ctx,id.startsWith('TEST-'));
      if(complete.has(id)) {
        await store?.deliveryMetric(id,'complete');message.ack();
      } else {
        if(message.attempts>=20) await store?.deliveryMetric(id,'retry20');
        retry(message);
      }
    }
    log('receipt_delivery',complete.size===items.length?'complete':'retry',items,started);
  }
}
