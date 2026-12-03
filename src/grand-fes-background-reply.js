import {FES_CLOSES,fesOpen,validateFesOrder} from './grand-fes-order.js';
import {venueLinks} from './grand-fes-venues.js';

export const draftNamespace='grand-fes-2027:submit-reply:';
const lifetime=15*60000, replyWindow=50000;
const codePattern=/^[a-f0-9]{32}$/;
export const applicationMarker=/^グランドフェス(テスト)?に申し込みました$/;

export async function draftObject(ctx,test,user) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(user));
  const hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
  return ctx.exports.GrandFesIntake.getByName(draftNamespace+(test?'test:':'live:')+hash,{locationHint:'apac'});
}
export async function prepareReplyOrder(ctx,user,test,body) {
  if(!fesOpen(Date.now(),test)) throw Error('fes_closed');
  const editor=body.editor??body.code,revision=body.revision??1;
  if(!codePattern.test(editor)||!Number.isSafeInteger(revision)||revision<1) throw Error('fes_input');
  const target=await draftObject(ctx,test,user);
  if(body.discard===true) return target.prepareReplyDraft(user,test,{editor,revision,discard:true});
  if(!codePattern.test(body.code)||typeof body.additional!=='boolean'||
     (body.venueLink!=null&&!/^[a-f0-9]{16}$/.test(body.venueLink))) throw Error('fes_input');
  if(!Object.hasOwn(venueLinks,body.venueLink)) return {ok:true,available:false};
  return target.prepareReplyDraft(user,test,{editor,revision,code:body.code,venueLink:body.venueLink,
    additional:body.additional,order:validateFesOrder(body.order)});
}
async function wake(tx,at) {
  const alarm=await tx.getAlarm();
  if(alarm===null || alarm>at) await tx.setAlarm(at);
}
export function saveReplyDraft(storage,user,test,input) {
  return storage.transaction(async tx=>{
    const now=Date.now();
    let until=now+lifetime;
    const {editor,revision,discard,...order}=input;
    const key='editor:'+editor,previous=await tx.get(key);
    if(previous && revision<previous.revision) return {ok:true,available:false};
    if(previous?.revision===revision && previous.code!==(discard?null:order.code)) throw Error('fes_input');
    if(previous?.code && previous.code!==order.code) {
      const old=await tx.get('draft:'+previous.code);
      if(old?.input && !old.event) {
        await tx.delete('draft:'+previous.code);
        await tx.put('retired:'+previous.code,{since:old.since,ended:now,until,route:venueLinks[old.input.venueLink]});
      }
    }
    if(!discard) {
      const d=await tx.get('draft:'+order.code);
      // Remember only code/expiry after erasure, so reloading an old review cannot restart its 15-minute window.
      const issued=await tx.get('issued:'+order.code);
      if(issued && (!d || issued.validUntil<=now)) return {ok:true,available:false};
      until=d?.until??until;
      if(d && (d.event || d.user!==user || d.editor!==editor || JSON.stringify(d.input)!==JSON.stringify(order))) throw Error('fes_input');
      if(!issued) await tx.put('issued:'+order.code,{validUntil:until,until:FES_CLOSES+lifetime});
      await tx.put('draft:'+order.code,{...d,user,test,editor,code:order.code,input:order,since:d?.since??now,until});
    }
    await tx.put('reply-owner',true);
    await tx.put(key,{code:discard?null:order.code,revision,until});
    await wake(tx,until);
    return discard?{ok:true,available:false}:{ok:true,code:order.code,until};
  });
}
export async function acceptReplySignal(ctx,route,event) {
  const match=applicationMarker.exec(event?.message?.text);
  if(!match) return null;
  const now=Date.now(),id=event.webhookEventId||event.message.id;
  if(event.type!=='message'||event.message.type!=='text'||event.source?.type!=='user'||
     !/^U[a-f0-9]{32}$/i.test(event.source.userId)||!/^[\w-]{1,128}$/.test(id||'')||
     typeof event.replyToken!=='string'||!event.replyToken.length||event.replyToken.length>256||
     !Number.isSafeInteger(event.timestamp)||event.timestamp>now+5000||now-event.timestamp>=replyWindow) return 'handled';
  const target=await draftObject(ctx,Boolean(match[1]),event.source.userId);
  return target.receiveReplySignal(event.source.userId,{route,eventId:id,replyToken:event.replyToken,at:Math.min(event.timestamp,now)});
}
export function recordReplySignal(storage,user,event) {
  return storage.transaction(async tx=>{
    const seen='event:'+event.eventId,now=Date.now();
    const prior=await tx.get(seen);
    if(prior) return prior.fallback?'keyword':'handled';
    const retired=await tx.list({prefix:'retired:'});
    if([...retired.values()].some(d=>d.route===event.route && d.since<event.at && event.at<=d.ended)) {
      await tx.put(seen,{until:now+lifetime});await wake(tx,now+lifetime);return 'handled';
    }
    const eligible=[...(await tx.list({prefix:'draft:'})).values()].filter(d=>
      d.user===user && d.since<event.at && !d.event && d.until>now && venueLinks[d.input?.venueLink]===event.route).sort((a,b)=>b.since-a.since);
    if(!eligible.length) {
      await tx.put(seen,{fallback:true,until:now+lifetime});await tx.put('reply-owner',true);
      await wake(tx,now+lifetime);return 'keyword';
    }
    const d=eligible[0];
    // An event older than a subsequent review cannot confirm that subsequent review.
    // With simultaneous tabs we can only deliver a registration saved by its own HTTP request.
    if(eligible.length>1) {
      for(const item of eligible) {
        item.httpOnly=true;
        item.peers=[...new Set([...(item.peers||[]),...eligible.filter(other=>other.code!==item.code).map(other=>other.code)])];
        if(item!==d) await tx.put('draft:'+item.code,item);
      }
    }
    if(eligible.length>1 && d.since===eligible[1].since) {
      await tx.put('draft:'+d.code,d);
      await tx.put(seen,{until:now+lifetime});await wake(tx,now+lifetime);return 'handled';
    }
    await tx.put('draft:'+d.code,{...d,event,receivedAt:now});
    await tx.put(seen,{until:now+lifetime});
    await wake(tx,now);
    return 'handled';
  });
}
async function finishOne(storage,key,d,intake,gas,send,legacy) {
  const {event,user,test}=d,store=intake(test);
  const clear=()=>storage.delete(key);
  if(d.mark) {
    await store.queueSentMarks([{marks:[d.mark]}]);
    await clear();
    return;
  }
  const failed=async()=>{await store.noteReplyFailure(d.code);await clear();};
  if(Date.now()>=d.until) {if(event) await failed();else await clear();return;}
  if(!event) return;
  if(d.input && !d.httpOnly) {
    const outcome=await store.submitPublic(user,d.input,test,d.receivedAt,legacy);
    if(outcome.state==='rejected'||outcome.legacy||outcome.code!==d.code) {await clear();return;}
    delete d.input;await storage.put(key,d);
  }
  if(Date.now()-event.at>=replyWindow) {await failed();return;}
  const state=await store.state(user,d.code,test);
  if(d.httpOnly) {
    const acceptedBefore=s=>['pending','confirmed'].includes(s.state) && Number.isSafeInteger(s.at) && s.at<=event.at;
    if(!acceptedBefore(state)) {await clear();return;}
    // The same unnumbered signal could have come from either already submitted device.
    // An explicit venue keyword can return their complete history without attributing it to the wrong click.
    for(const code of d.peers||[]) if(acceptedBefore(await store.state(user,code,test))) {await clear();return;}
  }
  if(state.state==='rejected'||state.state==='review') {await clear();return;}
  if(state.state!=='confirmed'||state.code!==d.code||!state.id) return;
  const data=await store.cachedReceipts(user,event.route,state.id,test) ??
    await gas(event.route,{source:'grand_fes_requested_receipts',transport:'reply-only',
    receiptId:state.id,user,test,eventId:event.eventId,at:event.at});
  if(!data?.ok) throw Error('fes_reply_lookup');
  const rows=data.receipts;
  if(data.venueVerified!==true||data.transport!=='reply-only'||!Array.isArray(rows)||rows.length!==1||
     rows[0].to!==user||rows[0].route!==event.route||rows[0].id!==state.id||
     typeof rows[0].ledgerKey!=='string'||typeof rows[0].ledgerRoute!=='string') {await clear();return;}
  const response=await send({...event,user},rows);
  if(!response.ok) {
    if(response.status===429||response.status>=500) throw Error('fes_reply_transient');
    await failed();return;
  }
  const mark={id:state.id,route:rows[0].ledgerRoute,retryKey:rows[0].ledgerKey,transport:'reply-only'};
  await storage.put(key,{test,mark});
  await store.queueSentMarks([{marks:[mark]}]);await clear();
}
// Per-owner alarm. Each claimed review retries independently and survives LIFF being closed.
export async function finishReplyOrder(storage,intake,gas,send,legacy=false) {
  await storage.setAlarm(Date.now()+1200);
  const drafts=await storage.list({prefix:'draft:'});
  // Old numbered drafts are no longer accepted. Their previously scheduled alarm still erases the payload.
  await storage.delete('reply-order');
  await Promise.allSettled([...drafts].map(([key,d])=>finishOne(storage,key,d,intake,gas,send,legacy)));
  await storage.transaction(async tx=>{
    const now=Date.now();
    let next=Infinity;
    for(const [key,v] of await tx.list()) {
      if(v.until<=now) await tx.delete(key);
      else next=Math.min(next,v.until??Infinity,v.event||v.mark?now+1200:Infinity);
    }
    if(Number.isFinite(next)) await tx.setAlarm(next);else await tx.deleteAlarm();
  });
}
