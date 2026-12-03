import { DurableObject } from 'cloudflare:workers';
import {childNameKey,fesOpen,validateFesOrder} from './grand-fes-order.js';

const seqKey=n=>String(n).padStart(8,'0');
const publicState=r=>r ? {state:r.state,code:r.code,at:r.at,...(r.id?{id:r.id}:{}),...(r.reason?{reason:r.reason}:{})} : {state:'missing'};
const telemetry=(stage,result,count,started,extra={})=>console.log(JSON.stringify({
  event:'grand_fes_'+stage,result,count,ms:Date.now()-started,...extra
}));

export function intakeFor(ctx,test) {
  return ctx.exports.GrandFesIntake.getByName('grand-fes-2027:'+(test?'rehearsal':'live'),{locationHint:'apac'});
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

export class GrandFesIntake extends DurableObject {
  async digest(value) {
    const encoder=new TextEncoder();
    this.hashKey??=crypto.subtle.importKey('raw',encoder.encode(this.env.GAS_FORWARD_KEY),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const bytes=await crypto.subtle.sign('HMAC',await this.hashKey,encoder.encode('grand-fes-intake-v1\n'+value));
    return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
  }
  async state(user,code) {
    const owner=await this.digest('owner:'+user);
    const list=await this.ctx.storage.get('owner:'+owner)||[];
    const record=await this.ctx.storage.get('order:'+(code||list.at(-1)));
    if(!record || record.owner!==owner) return {state:'missing',hasHistory:list.length>0};
    return {...publicState(record),hasHistory:list.length>0};
  }
  async accept(user,input,test,receivedAt) {
    const {code,additional=false,venueLink=null}=input;
    if(!/^[a-f0-9]{32}$/.test(code)||typeof additional!=='boolean'||(venueLink!=null && !/^[a-f0-9]{16}$/.test(venueLink))) throw Error('fes_input');
    const order=validateFesOrder(input.order);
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
      if((await txn.get(children.map(k=>'child:'+k))).size) throw Error('fes_child_registered');
      const meta=await txn.get('meta')||{seq:0,at:0,pending:0,lastNumber:0};
      if(meta.lastNumber+meta.pending>=999) throw Error('fes_numbers_exhausted');
      const seq=meta.seq+1, at=Math.max(receivedAt,meta.at+1);
      const record={code,seq,at,owner,hash,children,state:'pending',tries:0,test,
        entry:{route:null,user,code,at,test,expectVenueChat:false,additional,venueLink,order}};
      await txn.put('order:'+code,record);
      await txn.put(ownerKey,[...list,code]);
      for(const child of children) await txn.put('child:'+child,code);
      await txn.put('pending:'+seqKey(seq),code);
      await txn.put('meta',{...meta,seq,at,pending:meta.pending+1});
      // An existing retry alarm must not be postponed by the arrival of another family.
      if(await txn.getAlarm()===null) await txn.setAlarm(Date.now()+300);
      return publicState(record);
    });
    telemetry('intake',result.state,1,receivedAt);
    return result;
  }
  async alarm() {
    if(this.running) return this.running;
    this.running=this.drain().finally(()=>{this.running=null;});
    return this.running;
  }
  async drain() {
    const start=Date.now(),storage=this.ctx.storage;
    // Persist a safety alarm before touching either external system.
    await storage.setAlarm(start+30000);
    try {
      const pending=await storage.list({prefix:'pending:',limit:20});
      if(pending.size) {
        const records=await storage.get([...pending.values()].map(code=>'order:'+code));
        const batch=[...pending.values()].map(code=>records.get('order:'+code));
        const data=await fesGas(this.env,null,JSON.stringify({source:'grand_fes_confirm_batch',entries:batch.map(r=>r.entry)}));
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
                if(outcome.route) await txn.put('delivery:'+record.code,{id:outcome.id,route:outcome.route});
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
      const delivery=await storage.list({prefix:'delivery:',limit:20});
      if(delivery.size) {
        await this.env.GRAND_FES_RECEIPTS.sendBatch([...delivery.values()].map(body=>({body,contentType:'json'})));
        await storage.delete([...delivery.keys()]);
      }
      await storage.transaction(async txn=>{
        const meta=await txn.get('meta');
        if(meta) await txn.put('meta',{...meta,failures:0});
        const next=[...(await txn.list({prefix:'pending:',limit:1})).values()][0];
        if(next) {const r=await txn.get('order:'+next);await txn.setAlarm(Date.now()+(r.tries?1000*2**r.tries:1));}
        else if((await txn.list({prefix:'delivery:',limit:1})).size) await txn.setAlarm(Date.now()+1);
        else await txn.deleteAlarm();
      });
    } catch(_) {
      await storage.transaction(async txn=>{
        const meta=await txn.get('meta');const failures=(meta?.failures||0)+1;
        if(meta) await txn.put('meta',{...meta,failures});
        await txn.setAlarm(Date.now()+Math.min(60000,1000*2**Math.min(failures,6)));
        telemetry('ledger','retry',1,start,{attempt:failures});
      });
    }
  }
  async review(action,code) {
    if(action==='list') return [...(await this.ctx.storage.list({prefix:'review:'})).values()];
    return this.ctx.storage.transaction(async txn=>{
      if(action==='ack-quota') {await txn.delete('monthly:'+code);return {ok:true};}
      const r=await txn.get('order:'+code);
      if(r?.state!=='review') return {ok:false};
      r.state='pending';r.tries=0;
      await txn.put('order:'+code,r);await txn.put('pending:'+seqKey(r.seq),code);
      await txn.delete('review:'+code);await txn.setAlarm(Date.now()+1);
      return {ok:true};
    });
  }
  async deliveryMetric(id,kind) {
    if(!/^(?:TEST-)?GF27-\d{3}$/.test(id)) return;
    if(kind==='monthly') await this.ctx.storage.put('monthly:'+id,true);
    if(kind==='retry20') await this.ctx.storage.put('retry20:'+id,true);
    else await this.ctx.storage.delete('retry20:'+id);
  }
  async health() {
    const storage=this.ctx.storage;
    const [meta,pending,review,delivery,retry20,monthly]=await Promise.all([storage.get('meta'),
      ...['pending:','review:','delivery:','retry20:','monthly:'].map(prefix=>storage.list({prefix}))]);
    const code=pending.values().next().value;
    const oldest=code?await storage.get('order:'+code):null;
    const oldestSeconds=oldest?Math.max(0,Math.floor((Date.now()-oldest.at)/1000)):0;
    const lastNumber=meta?.lastNumber||0;
    return {ok:oldestSeconds<=300&&!review.size&&!monthly.size&&!retry20.size&&lastNumber<900,
      pending:pending.size,oldestSeconds,review:review.size,delivery:delivery.size,retry20:retry20.size,monthly:monthly.size,lastNumber};
  }
}
