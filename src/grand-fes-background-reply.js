import {fesOpen,validateFesOrder} from './grand-fes-order.js';

export const draftNamespace='grand-fes-2027:submit-reply:';
const draftKey='reply-order';
const draftLifetime=15*60*1000;
const replyWindow=50000;
const codePattern=/^[a-f0-9]{32}$/;
const marker=/^グランドフェス(テスト)? 申込受付\n照合番号 ([a-f0-9]{32})(?:\n[^\n]{1,120})?$/;

function draftObject(ctx,test,code) {
  return ctx.exports.GrandFesIntake.getByName(draftNamespace+(test?'test:':'live:')+code,{locationHint:'apac'});
}

export async function prepareReplyOrder(ctx,user,test,body) {
  if(typeof body.code!=='string' || !codePattern.test(body.code) || typeof body.additional!=='boolean' ||
    (body.venueLink!=null && !/^[a-f0-9]{16}$/.test(body.venueLink))) throw Error('fes_input');
  if(!fesOpen(Date.now(),test)) throw Error('fes_closed');
  const input={order:validateFesOrder(body.order),additional:body.additional,venueLink:body.venueLink??null,code:body.code};
  return draftObject(ctx,test,body.code).prepareReplyDraft(user,test,input);
}

export function saveReplyDraft(storage,user,test,input) {
  return storage.transaction(async txn=>{
    const existing=await txn.get(draftKey);
    if(existing) {
      if(existing.user!==user || existing.event || JSON.stringify(existing.input)!==JSON.stringify(input)) throw Error('fes_input');
    }
    const until=Date.now()+draftLifetime;
    await txn.put(draftKey,{user,test,input,until});
    await txn.setAlarm(until);
    return {ok:true,code:input.code,until};
  });
}

export async function acceptReplySignal(ctx,route,event) {
  if(event?.type!=='message' || event.message?.type!=='text') return false;
  const match=marker.exec(event.message.text);
  if(!match) return false;
  const id=event.webhookEventId||event.message.id,now=Date.now();
  if(event.source?.type==='user' && /^U[a-f0-9]{32}$/i.test(event.source.userId) &&
     /^[\w-]{1,128}$/.test(id||'') && typeof event.replyToken==='string' && event.replyToken.length>0 && event.replyToken.length<=256 &&
     Number.isSafeInteger(event.timestamp) && event.timestamp<=now+5000 && now-event.timestamp<replyWindow) {
    await draftObject(ctx,Boolean(match[1]),match[2]).receiveReplySignal(event.source.userId,
      {route,eventId:id,replyToken:event.replyToken,at:Math.min(event.timestamp,now)});
  }
  return true;
}

export function recordReplySignal(storage,user,event) {
  return storage.transaction(async txn=>{
    const d=await txn.get(draftKey);
    if(!d || d.user!==user || d.event || Date.now()>=d.until) return;
    await txn.put(draftKey,{...d,event,receivedAt:Date.now()});
    await txn.setAlarm(Date.now());
  });
}

// Each submitted family has its own durable alarm. Closing LIFF cannot cancel this work.
export async function finishReplyOrder(storage,intake,gas,send,legacy=false) {
  const d=await storage.get(draftKey);
  if(!d) return;
  if(!d.event) {
    if(Date.now()>=d.until) await storage.transaction(async txn=>{
      const current=await txn.get(draftKey);
      if(current && !current.event && Date.now()>=current.until) await txn.delete(draftKey);
    });
    return;
  }
  const clear=()=>storage.transaction(async txn=>{await txn.delete(draftKey);await txn.deleteAlarm();});
  const {event,user,test}=d;
  await storage.setAlarm(Date.now()+1200);
  if(d.mark) {
    if(Date.now()>=d.until) {await clear();return;}
    const marked=await gas(event.route,{source:'grand_fes_receipts_mark',entries:[d.mark]});
    if(marked?.receipts?.some(r=>r.id===d.mark.id) || Date.now()>=d.until) await clear();
    return;
  }
  const store=intake(test);
  if(d.input) {
    const outcome=await store.submitPublic(user,d.input,test,d.receivedAt,legacy);
    if(outcome.state==='rejected' || outcome.legacy || outcome.code!==d.input.code) {await clear();return;}
    d.code=d.input.code;delete d.input;
    await storage.put(draftKey,d);
  }
  if(Date.now()-event.at>=replyWindow) {await clear();return;}
  const state=await store.state(user,d.code,test);
  if(state.state==='rejected') {await clear();return;}
  if(state.state!=='confirmed' || state.code!==d.code || !state.id) return;
  const data=await gas(event.route,{source:'grand_fes_requested_receipts',transport:'reply-only',
    receiptId:state.id,user,test,eventId:event.eventId,at:event.at});
  if(!data?.ok) throw Error('fes_reply_lookup');
  const rows=data.receipts;
  if(data.venueVerified!==true || data.transport!=='reply-only' || !Array.isArray(rows) || rows.length!==1 ||
    rows[0].to!==user || rows[0].route!==event.route || rows[0].id!==state.id ||
    typeof rows[0].ledgerKey!=='string' || typeof rows[0].ledgerRoute!=='string') {await clear();return;}
  const response=await send({...event,user},rows);
  if(!response.ok) {
    if(response.status===429 || response.status>=500) throw Error('fes_reply_transient');
    await clear();return;
  }
  // Persist success before marking the sheet. A retried alarm must never send a second reply.
  d.mark={id:state.id,route:rows[0].ledgerRoute,retryKey:rows[0].ledgerKey,transport:'reply-only'};
  delete d.event.replyToken;
  await storage.put(draftKey,d);
}

