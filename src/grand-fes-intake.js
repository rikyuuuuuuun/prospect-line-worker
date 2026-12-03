import { DurableObject } from 'cloudflare:workers';
import {childNameKey,fesOpen,validateFesOrder} from './grand-fes-order.js';
import {chatProofNamespace,createProof,updateProof} from './grand-fes-chat-proof.js';
import {draftNamespace,saveReplyDraft,recordReplySignal,finishReplyOrder} from './grand-fes-background-reply.js';
import {replyToGrandFesSubmission_} from './index.js';

const seqKey=n=>String(n).padStart(8,'0');
const receiptLifetime=15*60000;
const receiptExpiry=(id,until)=>'expiry:'+String(until).padStart(13,'0')+':'+id;
function validCachedReceipt(row,record) {
  return row && row.to===record.entry.user && !record.entry.form && row.id===record.id &&
    (record.test?/^TEST-GF27-\d{3}$/:/^GF27-\d{3}$/).test(row.id) &&
    typeof row.text==='string' && typeof row.route==='string' && row.route.length>0 &&
    typeof row.ledgerKey==='string' && typeof row.ledgerRoute==='string' && typeof row.retryKey==='string';
}
async function forgetReceipt(tx,id) {
  const r=await tx.get('receipt:'+id);
  if(r) await tx.delete(['receipt:'+id,receiptExpiry(id,r.until)]);
}
async function removeExpired(tx,now) {
  for(const [key,id] of await tx.list({prefix:'expiry:'})) {
    if(Number(key.slice(7,20))>now) break;
    await forgetReceipt(tx,id);await tx.delete(key);
  }
}
const publicState=r=>r ? {state:r.state,code:r.code,at:r.at,...(r.id?{id:r.id}:{}),...(r.reason?{reason:r.reason}:{})} : {state:'missing'};
const telemetry=(stage,result,count,started,extra={})=>console.log(JSON.stringify({
  event:'grand_fes_'+stage,result,count,ms:Date.now()-started,...extra
}));

export function intakeFor(ctx,test) {
  return ctx.exports.GrandFesIntake.getByName('grand-fes-2027:'+(test?'rehearsal':'live'),{locationHint:'apac'});
}

export async function syncLegacyFesIndex(ctx,confirmed,results) {
  if(!ctx?.exports?.GrandFesIntake || !Array.isArray(results)) return;
  for(const {entry} of confirmed) {
    const result=results.find(r=>r.code===entry.code && r.state==='confirmed');
    if(result) await intakeFor(ctx,entry.test).noteLegacy(entry.user,result.id,entry.code);
  }
}

export async function fesGas(env,route,body) {
  if(!env.GAS_FORWARD_KEY || !env.GAS_WEBHOOK_URL) throw Error('fes_unavailable');
  const target=new URL(env.GAS_WEBHOOK_URL);
  target.searchParams.set('key',env.GAS_FORWARD_KEY);target.searchParams.set('route',route||'a/saitama-shibakawa');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),25000);
  try {
    const response=await fetch(target,{method:'POST',headers:{'content-type':'application/json'},body,signal:controller.signal});
    if(!response.ok) {await response.body?.cancel();throw Error('fes_unavailable');}
    return await response.json();
  } finally {clearTimeout(timer);}
}

// All live and rehearsal screen reads share this named coordinator. Admission and webhook replies bypass it.
export async function screenFesGas(ctx,env,route,body) {
  const id=crypto.randomUUID();
  let gate,timer,expires;
  try {
    gate=ctx.exports.GrandFesIntake.getByName('grand-fes-2027:screen-reads',{locationHint:'apac'});
    expires=await Promise.race([gate.openScreenRead(id),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('gate_timeout')),2000);
    })]);
  } catch {
    // The gate is an overload safeguard, not a dependency for looking up an existing receipt.
    return fesGas(env,route,body);
  } finally {clearTimeout(timer);}
  if(!expires) throw Error('fes_screen_busy');
  try {
    if(expires-Date.now()<25000) throw Error('fes_screen_busy');
    return await fesGas(env,route,body);
  } finally {
    const release=gate.closeScreenRead(id).catch(()=>{});
    if(ctx.waitUntil) ctx.waitUntil(release);else await release;
  }
}

export class GrandFesIntake extends DurableObject {
  openScreenRead(id) {
    return this.ctx.storage.transaction(async tx=>{
      const now=Date.now(),leases=(await tx.get('screen-leases')||[]).filter(slot=>slot.until>now);
      if(leases.length>=15) return false;
      leases.push({id,until:now+26000});
      await tx.put('screen-leases',leases);
      return now+26000;
    });
  }
  closeScreenRead(id) {
    return this.ctx.storage.transaction(async tx=>{
      const leases=await tx.get('screen-leases')||[];
      const active=leases.filter(slot=>slot.until>Date.now() && slot.id!==id);
      if(active.length) await tx.put('screen-leases',active);else await tx.delete('screen-leases');
    });
  }
  prepareReplyDraft(user,test,input) { return saveReplyDraft(this.ctx.storage,user,test,input); }
  receiveReplySignal(user,event) { return recordReplySignal(this.ctx.storage,user,event); }
  createChatProof(owner,route,id) {
    return createProof(this.ctx.storage,owner,route,id);
  }
  updateChatProof(owner,match) {
    return updateProof(this.ctx.storage,owner,match);
  }
  async lookupKey() {
    // Internal lookup hashes have to survive rotation of the GAS forwarding credential.
    const raw=await this.ctx.storage.transaction(async txn=>{
      const stored=await txn.get('lookup-salt');
      if(stored) return stored;
      const hex=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
      await txn.put('lookup-salt',hex);
      return hex;
    });
    return crypto.subtle.importKey('raw',new TextEncoder().encode(raw),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  }
  async receiptCheckpoint(key,value) {
    if(typeof key!=='string'||!/^(?:reply:)?[a-f0-9-]{36}$/i.test(key)) throw Error('fes_input');
    const k='receipt-event:'+key;
    if(value===undefined) return this.ctx.storage.get(k);
    if(!['replying','sent','done','closed'].includes(value)) throw Error('fes_input');
    return this.ctx.storage.transaction(async txn=>{
      const old=await txn.get(k);
      if(['closed','done','monthly','push'].includes(old) || (old==='sent' && value!=='done')) return old;
      await txn.put(k,value);return value;
    });
  }
  async digest(value) {
    const encoder=new TextEncoder();
    this.hashKey??=this.lookupKey().catch(error=>{this.hashKey=null;throw error;});
    const bytes=await crypto.subtle.sign('HMAC',await this.hashKey,encoder.encode('grand-fes-intake-v1\n'+value));
    return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
  }
  async cachedReceipts(user,route,id,test) {
    const owner=await this.digest('owner:'+user);
    return this.ctx.storage.transaction(async tx=>{
      let ids=id?[id]:null;
      if(!ids) {
        const history=await tx.get('history:'+owner+':'+route);
        if(!history||history.version!==await tx.get('history-version:'+owner)) return null;
        ids=history.ids;
      }
      if(!ids.length || ids.length>128) return null;
      const rows=await tx.get(ids.map(value=>'receipt:'+value)),receipts=[];
      for(const value of ids) {
        if(value.startsWith('TEST-')!==test) return null;
        const saved=rows.get('receipt:'+value);
        if(!saved||saved.row.to!==user) return null;
        if(saved.until<=Date.now()) {await forgetReceipt(tx,value);return null;}
        if(saved.row.route!==route) return id?{ok:true,venueVerified:true,transport:'reply-only',receipts:[]}:null;
        receipts.push(saved.row);
      }
      return {ok:true,venueVerified:true,transport:'reply-only',receipts};
    });
  }

  async claimKeyword(eventKey,tokenHash,marks) {
    return this.ctx.storage.transaction(async tx=>{
      const key='keyword:'+eventKey,old=await tx.get(key),now=Date.now();
      const state=await tx.get('receipt-event:'+eventKey);
      if(state==='sent'||state==='done'||state==='closed') return state;
      if(old && old.tokenHash!==tokenHash) return 'closed';
      if(old?.lease>now) return 'busy';
      await tx.put(key,{tokenHash,marks,lease:now+12000});return 'claimed';
    });
  }
  async finishKeyword(eventKey,state) {
    return this.ctx.storage.transaction(async tx=>{
      const key='keyword:'+eventKey,job=await tx.get(key);
      if(!job) return;
      if(state==='retry') {await tx.put(key,{...job,lease:0});return;}
      await tx.put('receipt-event:'+eventKey,state);
      if(state==='sent') {
        for(const mark of job.marks) await forgetReceipt(tx,mark.id);
        await tx.put('sent-keyword:'+eventKey,{eventKey,marks:job.marks});
        const alarm=await tx.getAlarm();
        if(alarm===null||alarm>Date.now()+15000) await tx.setAlarm(Date.now()+15000);
      }
      await tx.delete(key);
    });
  }
  async queueSentMarks(groups) {
    const now=Date.now();
    return this.ctx.storage.transaction(async tx=>{
      for(const group of groups) {
        const {eventKey}=group;
        const marks=eventKey?(await tx.get('sent-keyword:'+eventKey))?.marks:group.marks;
        if(!marks) continue;
        for(const m of marks) {
          if(!/^(?:TEST-)?GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})$/.test(m.id) || m.transport!=='reply-only' ||
             typeof m.route!=='string' || typeof m.retryKey!=='string') throw Error('fes_input');
          await forgetReceipt(tx,m.id);
          await tx.put('mark:'+m.id,m);
        }
        if(eventKey) {
          await tx.put('receipt-event:'+eventKey,'done');await tx.delete('sent-keyword:'+eventKey);
        }
      }
      const alarm=await tx.getAlarm();
      if(alarm===null||alarm>now+2000) await tx.setAlarm(now+2000);
    });
  }
  async flushMarks() {
    const storage=this.ctx.storage,now=Date.now();
    const due=await storage.get('mark-retry-at')||0;
    if(now<due || (await storage.list({prefix:'pending:',limit:1})).size) return;
    const waiting=await storage.list({prefix:'sent-keyword:',limit:50});
    if(waiting.size) await this.queueSentMarks([...waiting.values()]);
    let marks=[...(await storage.list({prefix:'mark:',limit:this.smallMarksUntil>now?10:50})).values()];
    if(!marks.length) return;
    const mark=entries=>fesGas(this.env,null,JSON.stringify({source:'grand_fes_receipts_mark',entries}));
    try {
      let result=await mark(marks);
      if(marks.length>10 && result?.ok===false && result.message==='fes_input') {
        this.smallMarksUntil=now+60000;
        if((await storage.list({prefix:'pending:',limit:1})).size) return;
        marks=marks.slice(0,10);result=await mark(marks);
      }
      if(!result?.ok||!Array.isArray(result.receipts)) throw Error('fes_mark_retry');
      const saved=new Set(result.receipts.map(r=>r.id));
      await storage.transaction(async tx=>{
        for(const m of marks) if(saved.has(m.id)) await tx.delete('mark:'+m.id);
        if(marks.some(m=>!saved.has(m.id))) await tx.put('mark-retry-at',Date.now()+30000);
        else await tx.delete('mark-retry-at');
      });
    } catch {
      await storage.put('mark-retry-at',Date.now()+30000);
    }
  }
  async noteLegacy(user,id,code) {
    if(!/^U[\da-f]{32}$/i.test(user)||!/^(?:TEST-)?GF27-\d{3}$/.test(id)) return;
    const owner=await this.digest('owner:'+user);
    await this.ctx.storage.transaction(async txn=>{
      await txn.put('legacy:'+owner,{state:'confirmed',legacy:true,id});
      await txn.delete('history-version:'+owner);
      if(code) await txn.put('legacy-code:'+owner+':'+code,{state:'confirmed',legacy:true,id,code});
      const meta=await txn.get('meta')||{seq:0,at:0,pending:0,lastNumber:0};
      meta.lastNumber=Math.max(meta.lastNumber,Number(id.slice(-3)));
      await txn.put('meta',meta);
    });
  }
  async ensureSeed(test) {
    if(this.seeded || await this.ctx.storage.get('seeded')) {this.seeded=true;return;}
    this.seeding??=this.seed(test).finally(()=>{this.seeding=null;});
    return this.seeding;
  }
  async seed(test) {
    const data=await fesGas(this.env,null,JSON.stringify({source:'grand_fes_intake_seed',test}));
    if(data?.ok!==true || !Array.isArray(data.owners)||!Number.isInteger(data.lastNumber)||data.lastNumber<0||data.lastNumber>999) throw Error('fes_unavailable');
    // Existing registrations stay discoverable after the cutover on a new phone.
    // Persist only keyed lookup hashes, receipt numbers and ordering metadata.
    for(let offset=0;offset<data.owners.length;offset+=32) {
      const entries=await Promise.all(data.owners.slice(offset,offset+32).map(async row=>{
        const owner=await this.digest('owner:'+row.user);
        const children=await Promise.all(row.names.map(name=>this.digest('child:'+row.user+':'+childNameKey(name))));
        return {id:row.id,owner,children};
      }));
      await this.ctx.storage.transaction(async txn=>{
        for(const {id,owner,children} of entries) {
          const old=await txn.get('legacy:'+owner);
          if(!old||old.id<id) await txn.put('legacy:'+owner,{state:'confirmed',id,legacy:true});
          for(const child of children) await txn.put('child:'+child,id);
        }
      });
    }
    await this.ctx.storage.transaction(async txn=>{
      const meta=await txn.get('meta')||{seq:0,at:0,pending:0,lastNumber:0};
      await txn.put('meta',{...meta,lastNumber:Math.max(data.lastNumber,meta.lastNumber)});
      await txn.put('seeded',true);
    });
    this.seeded=true;
  }
  async state(user,code,test=false) {
    const owner=await this.digest('owner:'+user);
    if(code) {
      const staged=await this.ctx.storage.get('stage:'+code);
      if(staged?.owner===owner) {
        const done=await this.ctx.storage.get('legacy-code:'+owner+':'+staged.code);
        return done ? {...done,hasHistory:true} : {state:staged.queued?'pending':'missing',code:staged.code,legacy:true,hasHistory:false};
      }
    }
    await this.ensureSeed(test);
    const list=await this.ctx.storage.get('owner:'+owner)||[];
    const record=await this.ctx.storage.get('order:'+(code||list.at(-1)));
    if(!record || record.owner!==owner) {
      const legacy=await this.ctx.storage.get('legacy:'+owner);
      const specific=code && await this.ctx.storage.get('legacy-code:'+owner+':'+code);
      if(specific || (!code && legacy)) return {...(specific||legacy),hasHistory:true};
      return {state:'missing',hasHistory:list.length>0||Boolean(legacy),legacy:Boolean(legacy)};
    }
    return {...publicState(record),hasHistory:list.length>0};
  }
  async legacyOrder(user,input,test,at) {
    const {code,additional=false,venueLink=null}=input;
    if(!/^[a-f0-9]{32}$/.test(code)||typeof additional!=='boolean') throw Error('fes_input');
    const order=validateFesOrder(input.order);
    const owner=await this.digest('owner:'+user),hash=await this.digest(JSON.stringify([user,additional,venueLink,order]));
    const durable=await this.ctx.storage.get('order:'+code);
    if(durable) {
      if(durable.owner!==owner||durable.hash!==hash) throw Error('fes_input');
      return publicState(durable);
    }
    if(!fesOpen(at,test)) throw Error('fes_closed');
    const key='stage:'+code;
    let intent=await this.ctx.storage.get(key);
    if(!intent) {
      const stage=await fesGas(this.env,null,JSON.stringify({source:'grand_fes_submit',lineUserId:user,order,code,additional,venueLink,staffRehearsal:test}));
      if(stage?.ok && stage.receipt?.id) {
        await this.noteLegacy(user,stage.receipt.id,code);
        return {state:'confirmed',id:stage.receipt.id,code,legacy:true};
      }
      if(!stage?.ok || !/^[a-f0-9]{32}$/.test(stage.confirmationCode)) throw Error(stage?.message||'fes_unavailable');
      // Old GAS generates its own code. Pick one winner before queueing, even if two tabs staged twice.
      intent=await this.ctx.storage.transaction(async txn=>{
        const prior=await txn.get(key);
        if(prior) return prior;
        const candidate={owner,hash,code:stage.confirmationCode,at};
        await txn.put(key,candidate);
        return candidate;
      });
    }
    if(intent.owner!==owner || intent.hash!==hash) throw Error('fes_input');
    if(!intent.queued) {
      await this.env.LINE_WEBHOOK_QUEUE.send({v:2,kind:'grand_fes_confirm',user,code:intent.code,at:intent.at,test,expectVenueChat:false});
      await this.ctx.storage.put(key,{...intent,queued:true});
    }
    return {state:'pending',code:intent.code,legacy:true,at:intent.at};
  }
  inArrivalOrder(operation) {
    // Reserve the position synchronously, before even the first profile/order hash awaits.
    const result=(this.admissionTail||Promise.resolve()).then(operation);
    this.admissionTail=result.then(()=>{},()=>{});
    return result;
  }
  acceptForm(user,order,receivedAt) {
    return this.inArrivalOrder(async()=>{
      if(!/^FORM-[a-f0-9]{24}$/.test(user)||!Number.isSafeInteger(receivedAt)) throw Error('fes_input');
      const code=(await this.digest('form:'+user)).slice(0,32);
      return this.saveOrder(user,{order,additional:false,code},false,receivedAt,true);
    });
  }
  accept(user,input,test,receivedAt) {
    return this.inArrivalOrder(()=>this.saveOrder(user,input,test,receivedAt,false));
  }
  async submitPublic(user,input,test,at,legacy) {
    try {
      return await (legacy ? this.legacyOrder(user,input,test,at) : this.accept(user,input,test,at));
    } catch(error) {
      const reasons=['fes_input','fes_phone','fes_gender','fes_kana','fes_duplicate_child','fes_child_registered','fes_numbers_exhausted','fes_closed'];
      if(reasons.includes(error.message)) return {state:'rejected',reason:error.message};
      throw Error('fes_unavailable');
    }
  }
  async saveOrder(user,input,test,receivedAt,form) {
    const {code,additional=false,venueLink=null}=input;
    if(!/^[a-f0-9]{32}$/.test(code)||typeof additional!=='boolean'||(venueLink!=null && !/^[a-f0-9]{16}$/.test(venueLink))) throw Error('fes_input');
    const order=validateFesOrder(input.order);
    await this.ensureSeed(test);
    const [owner,hash,...children]=await Promise.all([this.digest('owner:'+user),
      this.digest(JSON.stringify([user,additional,venueLink,order])),
      ...order.children.map(c=>this.digest('child:'+user+':'+childNameKey(c.name)))]);
    const result=await this.ctx.storage.transaction(async txn=>{
      const saved=await txn.get('order:'+code);
      if(saved) {
        if(saved.owner!==owner || saved.hash!==hash) throw Error('fes_input');
        return publicState(saved);
      }
      if(!fesOpen(receivedAt,test)) throw Error('fes_closed');
      const ownerKey='owner:'+owner;
      const list=await txn.get(ownerKey)||[];
      if(list.length && !additional) return publicState(await txn.get('order:'+list.at(-1)));
      const legacy=await txn.get('legacy:'+owner);
      if(legacy && !additional) return {...legacy,code};
      if((await txn.get(children.map(k=>'child:'+k))).size) throw Error('fes_child_registered');
      const meta=await txn.get('meta')||{seq:0,at:0,pending:0,lastNumber:0};
      if(meta.lastNumber+meta.pending>=999) throw Error('fes_numbers_exhausted');
      const seq=meta.seq+1, at=Math.max(receivedAt,meta.at+1);
      const record={code,seq,at,owner,hash,children,state:'pending',tries:0,test,
        entry:{route:null,user,code,at,arrivedAt:receivedAt,acceptedAt:Math.max(receivedAt,Date.now()),test,expectVenueChat:false,additional,venueLink,order,...(form?{form:true}:{})}};
      await txn.put('order:'+code,record);
      await txn.put(ownerKey,[...list,code]);
      for(const child of children) await txn.put('child:'+child,code);
      await txn.put('pending:'+seqKey(seq),code);
      await txn.put('meta',{...meta,seq,at,pending:meta.pending+1,lastArrival:Date.now()});
      const alarm=await txn.getAlarm();
      if(alarm===null || (!meta.pending && alarm>Date.now()+300)) await txn.setAlarm(Date.now()+300);
      return publicState(record);
    });
    telemetry('intake',result.state,1,receivedAt);
    return result;
  }
  async alarm() {
    const objectName=this.ctx.id?.name;
    if(objectName?.startsWith(draftNamespace) || (!objectName && (await this.ctx.storage.get('reply-owner') || await this.ctx.storage.get('reply-order')))) {
      return finishReplyOrder(this.ctx.storage,test=>intakeFor(this.ctx,test),
        (route,body)=>fesGas(this.env,route,JSON.stringify(body)),
        (body,rows)=>replyToGrandFesSubmission_(this.env,body,rows),this.env.GRAND_FES_INTAKE==='legacy');
    }
    if(objectName?.startsWith(chatProofNamespace) || (!objectName && await this.ctx.storage.get('chat-proof'))) {
      await this.ctx.storage.delete('chat-proof');
      return;
    }
    if(this.running) return this.running;
    this.running=this.drain().finally(()=>{this.running=null;});
    return this.running;
  }
  async drain() {
    const start=Date.now(),storage=this.ctx.storage;
    // Persist a safety alarm before touching either external system.
    await storage.setAlarm(start+30000);
    try {
      await storage.transaction(tx=>removeExpired(tx,start));
      const batchLimit=this.v61Until>Date.now()?20:50;
      const writeAfter=(await storage.get('meta'))?.writeAfter||0;
      const pending=start>=writeAfter?await storage.list({prefix:'pending:',limit:batchLimit}):new Map();
      if(pending.size) {
        const records=await storage.get([...pending.values()].map(code=>'order:'+code));
        let batch=[...pending.values()].map(code=>records.get('order:'+code));
        const confirm=rows=>fesGas(this.env,null,JSON.stringify({source:'grand_fes_confirm_batch',entries:rows.map(r=>r.entry)}));
        let data=await confirm(batch);
        if(batch.length>20 && data?.ok===false && data.message==='fes_input') {
          // v61 rejects oversized envelopes before processing any entry. Retry the same leading rows.
          this.v61Until=Date.now()+60000;
          batch=batch.slice(0,20);
          data=await confirm(batch);
        }
        // An older GAS may acknowledge just the envelope. Only explicit, complete results can retire work.
        if(!data?.ok || !Number.isInteger(data.lastNumber) || data.lastNumber<0 || data.lastNumber>999 ||
          !Array.isArray(data.results) || data.results.length!==batch.length) throw Error('fes_batch_unconfirmed');
        const results=new Map(data.results.map(r=>[r.code,r]));
        if(batch.some(r=>{const v=results.get(r.code);return !v || !['confirmed','rejected','retry'].includes(v.state) ||
          (v.state==='confirmed' && !(r.test?/^TEST-GF27-\d{3}$/:/^GF27-\d{3}$/).test(v.id));})) throw Error('fes_batch_unconfirmed');
        await storage.transaction(async txn=>{
          const meta=await txn.get('meta');meta.lastNumber=Math.max(data.lastNumber,meta.lastNumber);
          for(const record of batch) {
            const outcome=results.get(record.code);
            if(outcome.state==='retry' && outcome.reason==='fes_predecessor') continue;
            record.tries++;
            // Keep only public error codes, never an upstream exception or its payload.
            record.reason=/^fes_[a-z_]{1,48}$/.test(outcome.reason||'')?outcome.reason:'fes_unavailable';
            if(outcome.state==='retry' && record.tries<=2) {
              await txn.put('order:'+record.code,record);
              continue;
            }
            await txn.delete('pending:'+seqKey(record.seq));
            if(outcome.state==='retry') {
              record.state='review';await txn.put('review:'+record.code,{code:record.code,reason:record.reason,at:record.at});
            } else {
              meta.pending--;
              record.state=outcome.state;
              if(outcome.state==='confirmed') {
                delete record.reason;record.id=outcome.id;
                await txn.put('history-version:'+record.owner,record.code);
                if(validCachedReceipt(outcome.receipt,record)) {
                  const row=outcome.receipt,until=Date.now()+receiptLifetime;
                  await txn.put('receipt:'+row.id,{row,until});
                  await txn.put(receiptExpiry(row.id,until),row.id);
                  if(Array.isArray(outcome.receiptIds) && outcome.receiptIds.includes(row.id)) {
                    await txn.put('history:'+record.owner+':'+row.route,{version:record.code,ids:outcome.receiptIds});
                  }
                }
              } else {
                const key='owner:'+record.owner;
                await txn.put(key,(await txn.get(key)||[]).filter(c=>c!==record.code));
                for(const child of record.children) await txn.delete('child:'+child);
              }
              delete record.entry;delete record.children;
            }
            await txn.put('order:'+record.code,record);
          }
          await txn.put('meta',meta);
        });
        telemetry('ledger','processed',batch.length,start,{waitMs:start-batch[0].at});
      }
      // Let a burst of confirmations finish before taking the shared GAS write lock for delivery marks.
      const quietAt=((await storage.get('meta'))?.lastArrival||0)+10000;
      if(!pending.size && Date.now()>=quietAt) await this.flushMarks();
      const delivery=await storage.list({prefix:'delivery:',limit:20});
      // The ledger commit already succeeded. Old unsent push intents are retired locally.
      if(delivery.size) await storage.delete([...delivery.keys()]);
      await storage.transaction(async txn=>{
        const meta=await txn.get('meta');
        if(meta && start>=writeAfter) await txn.put('meta',{...meta,failures:0,writeAfter:0});
        const next=[...(await txn.list({prefix:'pending:',limit:1})).values()][0];
        const first=(await txn.list({prefix:'expiry:',limit:1})).keys().next().value;
        let due=first?Number(first.slice(7,20)):Infinity;
        if(next) {
          const record=await txn.get('order:'+next);
          due=Math.min(due,Math.max(writeAfter,Date.now()+(record.tries?1000*2**record.tries:1)));
        } else if((await txn.list({prefix:'delivery:',limit:1})).size) due=Math.min(due,Date.now()+1);
        else if((await txn.list({prefix:'mark:',limit:1})).size || (await txn.list({prefix:'sent-keyword:',limit:1})).size) {
          due=Math.min(due,Math.max(Date.now()+1,(meta?.lastArrival||0)+10000,await txn.get('mark-retry-at')||0));
        }
        if(Number.isFinite(due)) await txn.setAlarm(due);else await txn.deleteAlarm();
      });
    } catch(_) {
      await storage.transaction(async txn=>{
        const meta=await txn.get('meta');const failures=(meta?.failures||0)+1;
        const retryAt=Date.now()+Math.min(15000,1000*2**Math.min(failures,4));
        if(meta) await txn.put('meta',{...meta,failures,writeAfter:retryAt});
        const first=(await txn.list({prefix:'expiry:',limit:1})).keys().next().value;
        await txn.setAlarm(Math.min(retryAt,first?Number(first.slice(7,20)):Infinity));
        telemetry('ledger','retry',1,start,{attempt:failures});
      });
    }
  }
  async review(action,code) {
    if(action==='list') return [...(await this.ctx.storage.list({prefix:'review:'})).values()];
    return this.ctx.storage.transaction(async txn=>{
      if(action==='ack-quota') {await txn.put('monthlyAck:'+code,true);await txn.delete('monthly:'+code);return {ok:true};}
      const r=await txn.get('order:'+code);
      if(r?.state!=='review') return {ok:false};
      r.state='pending';r.tries=0;
      await txn.put('order:'+code,r);await txn.put('pending:'+seqKey(r.seq),code);
      await txn.delete('review:'+code);await txn.setAlarm(Date.now()+1);
      return {ok:true};
    });
  }
  async deliveryMetric(id,kind) {
    if(!/^(?:TEST-)?GF27-\d{3}$/.test(id) && !(kind!=='monthly' && /^keyword-[a-f0-9]{32}$/.test(id))) return;
    if(kind==='monthly') await this.ctx.storage.transaction(async txn=>{
      if(!await txn.get('monthlyAck:'+id)) await txn.put('monthly:'+id,true);
    });
    if(kind==='retry20') await this.ctx.storage.put('retry20:'+id,true);
    else await this.ctx.storage.delete('retry20:'+id);
  }
  async noteReplyFailure(code) {
    if(/^[a-f0-9]{32}$/.test(code)) await this.ctx.storage.put('auto-failed:'+code,true);
  }
  async health() {
    const storage=this.ctx.storage;
    const [meta,seeded,pending,review,marks,ready,failed]=await Promise.all([storage.get('meta'),storage.get('seeded'),
      ...['pending:','review:','mark:','sent-keyword:','auto-failed:'].map(prefix=>storage.list({prefix}))]);
    const waiting=new Set([...marks.values()].map(mark=>mark.id));
    for(const group of ready.values()) for(const mark of group.marks) waiting.add(mark.id);
    const code=pending.values().next().value;
    const oldest=code?await storage.get('order:'+code):null;
    const oldestSeconds=oldest?Math.max(0,Math.floor((Date.now()-oldest.at)/1000)):0;
    const lastNumber=meta?.lastNumber||0;
    return {ok:oldestSeconds<=300&&!review.size&&lastNumber<900,
      initialized:Boolean(seeded),autoReplyFailures:failed.size,markBacklog:waiting.size,
      pending:pending.size,oldestSeconds,review:review.size,delivery:0,retry20:0,monthly:0,lastNumber};
  }
}
