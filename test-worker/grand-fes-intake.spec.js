import {exports} from 'cloudflare:workers';
import {reset,runInDurableObject,runDurableObjectAlarm} from 'cloudflare:test';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {contracts} from '../fixtures/grand-fes-order-contract.mjs';

// workerd schedules alarms against wall time even when Date.now is mocked.
const at=Math.max(Date.parse('2026-12-20T12:00:00+09:00'),Date.now()+86400000);
const id=n=>'U'+n.toString(16).padStart(32,'0');
const code=n=>n.toString(16).padStart(32,'0');
const stub=()=>exports.GrandFesIntake.getByName('grand-fes-2027:live');
const order=n=>({code:code(n),order:{...contracts()[0].input,phone:'09012345678'},additional:false});
let origin,onBatch,lastNumber,owners;
function confirmed(entries,from=0) {
  return {ok:true,lastNumber:from+entries.length,results:entries.map((entry,i)=>({
    code:entry.code,state:'confirmed',id:'GF27-'+String(from+i+1).padStart(3,'0'),route:''})),receipts:[]};
}
beforeEach(()=>{
  lastNumber=0;owners=[];onBatch=entries=>Response.json(confirmed(entries,lastNumber));
  origin=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    expect(new URL(url).hostname).toBe('gas.invalid');
    const payload=JSON.parse(init.body);
    if(payload.source==='grand_fes_intake_seed')return Response.json({ok:true,lastNumber,owners});
    expect(payload.source).toBe('grand_fes_confirm_batch');
    return onBatch(payload.entries);
  });
});
afterEach(async()=>{vi.restoreAllMocks();await reset();});

it('acceptance and its alarm commit together; a lost response can replay the same request',async()=>{
  const s=stub(),body=order(1);
  await runInDurableObject(s,async(instance,state)=>{
    if(instance.ensureSeed)await instance.ensureSeed(false);
    const original=state.storage.transaction.bind(state.storage);
    const txn=vi.spyOn(state.storage,'transaction').mockImplementation(fn=>original(t=>{
      t.setAlarm=async()=>{throw Error('alarm unavailable');};return fn(t);
    }));
    await expect(instance.accept(id(1),body,false,at)).rejects.toThrow('alarm unavailable');
    txn.mockRestore();
    expect(await state.storage.get('order:'+body.code)).toBeUndefined();
  });
  const one=await s.accept(id(1),body,false,at);
  const duplicate=await s.accept(id(1),body,false,at+1);
  expect(duplicate).toEqual(one);
  expect((await s.state(id(2),body.code)).state).toBe('missing');
  const edited={...body,order:{...body.order,parking:false}};
  await runInDurableObject(s,async instance=>{
    await expect(instance.accept(id(2),body,false,at+2)).rejects.toThrow('fes_input');
    await expect(instance.accept(id(1),edited,false,at+3)).rejects.toThrow('fes_input');
  });
  expect((await s.health()).pending).toBe(1);
  await runDurableObjectAlarm(s);
  expect((await s.state(id(1),body.code)).state).toBe('confirmed');
  await runInDurableObject(s,async(_,state)=>{
    expect(JSON.stringify(await state.storage.get('order:'+body.code))).not.toContain('09012345678');
  });
});

it('the same family may send the same child again; every order keeps its own number and a replay adds none',async()=>{
  const s=stub(),body={...order(1),additional:true},again={...body,code:code(2)};
  const first=await s.accept(id(1),body,false,at),second=await s.accept(id(1),again,false,at+1);
  expect(first.state).toBe('pending');expect(second).toEqual({...first,code:again.code,at:second.at});
  expect(await s.accept(id(1),body,false,at+2)).toEqual(first);
  expect(await s.accept(id(1),again,false,at+3)).toEqual(second);
  expect((await s.health()).pending).toBe(2);
  await runDurableObjectAlarm(s);
  const ids=[(await s.state(id(1),body.code)).id,(await s.state(id(1),again.code)).id];
  expect(new Set(ids).size).toBe(2);
  // An order without the flag (the Google Form and old pages) still returns the family's latest one.
  expect((await s.accept(id(1),{...body,code:code(3),additional:false},false,at+4)).code).toBe(again.code);
  expect((await s.health()).pending).toBe(0);
});

it('with an older GAS, a missing result or a lost committed response, accepted orders survive and retry in order',async()=>{
  const s=stub();
  await s.accept(id(1),order(1),false,at);
  await s.accept(id(2),order(2),false,at+1);
  const saved=new Map();
  const batches=[];
  onBatch=entries=>{
    batches.push(entries.map(e=>e.code));
    if(batches.length===1)return Response.json({ok:true,receipts:[]}); // legacy v60 response
    for(const e of entries)if(!saved.has(e.code))saved.set(e.code,'GF27-'+String(saved.size+1).padStart(3,'0'));
    if(batches.length===2)return Response.json({ok:true,lastNumber:2,results:[],receipts:[]});
    if(batches.length===3)throw new TypeError('disconnect after write');
    return Response.json(confirmed(entries));
  };
  const clock=vi.spyOn(Date,'now').mockReturnValue(at+1000);
  for(let i=0;i<3;i++){
    await runDurableObjectAlarm(s);
    expect((await s.health()).pending).toBe(2);
    clock.mockReturnValue(await runInDurableObject(s,(_,ctx)=>ctx.storage.getAlarm()));
  }
  await runDurableObjectAlarm(s);
  expect((await s.health()).pending).toBe(0);
  expect(saved.size).toBe(2);
  expect(batches).toEqual(Array(4).fill([code(1),code(2)]));
});

it('preserves new accepts that arrive during a slow ledger write',async()=>{
  const s=stub();
  await s.accept(id(1),order(1),false,at);
  await runInDurableObject(s,async instance=>{
    const started=Promise.withResolvers(),gate=Promise.withResolvers();
    onBatch=async entries=>{started.resolve();await gate.promise;return Response.json(confirmed(entries));};
    const alarm=instance.alarm();
    await started.promise;
    await instance.accept(id(2),order(2),false,at+10);
    gate.resolve();await alarm;
  });
  expect((await s.health()).pending).toBe(1);
  onBatch=entries=>Response.json(confirmed(entries,1));
  await runDurableObjectAlarm(s);
  expect((await s.state(id(2),code(2))).id).toBe('GF27-002');
});

it('reads existing ledger numbers before admission and rejects the thousandth number',async()=>{
  lastNumber=998;
  const s=stub();
  expect((await s.accept(id(1),order(1),false,at)).state).toBe('pending');
  await runInDurableObject(s,async instance=>{
    await expect(instance.accept(id(2),order(2),false,at+1)).rejects.toThrow('fes_numbers_exhausted');
  });
  expect((await s.health()).lastNumber).toBe(998);
});

it('a family whose validation finishes later retains its arrival position ahead of later arrivals',async()=>{
  const s=stub();
  await runInDurableObject(s,async(instance,state)=>{
    await instance.ensureSeed(false);
    const started=Promise.withResolvers(),resume=Promise.withResolvers();
    const digest=instance.digest.bind(instance);
    const guarded=vi.spyOn(instance,'digest').mockImplementation(async value=>{
      if(value==='owner:'+id(1)){started.resolve();await resume.promise;}
      return digest(value);
    });
    const first=instance.accept(id(1),order(1),false,at);
    await started.promise;
    const second=instance.accept(id(2),order(2),false,at+1);
    // Let later cryptographic reads finish while the first family's hash is delayed.
    await new Promise(resolve=>setTimeout(resolve,25));
    resume.resolve();await Promise.all([first,second]);guarded.mockRestore();
    const [a,b]=await Promise.all([state.storage.get('order:'+code(1)),state.storage.get('order:'+code(2))]);
    expect(a.seq).toBeLessThan(b.seq);
  });
});

it('a transient error reaches review after two retries; a blocked successor retains its own retry budget',async()=>{
  const s=stub();
  await s.accept(id(1),order(1),false,at);
  await s.accept(id(2),order(2),false,at+1);
  let fixed=false,firstAttempts=0;
  onBatch=entries=>{
    if(fixed||!entries.some(e=>e.code===code(1))){
      expect(firstAttempts).toBe(3);
      return Response.json(confirmed(entries,fixed?1:0));
    }
    firstAttempts++;
    return Response.json({ok:true,receipts:[],lastNumber:0,results:entries.map(e=>({
      code:e.code,state:'retry',reason:e.code===code(1)?'fes_ledger_unavailable':'fes_predecessor'}))});
  };
  for(let i=0;i<3;i++)await runDurableObjectAlarm(s);
  expect((await s.health()).review).toBe(1);
  if((await s.state(id(2),code(2))).state==='pending')await runDurableObjectAlarm(s);
  expect((await s.state(id(2),code(2))).state).toBe('confirmed');
  fixed=true;
  expect(await s.review('retry',code(1))).toEqual({ok:true});
  await runDurableObjectAlarm(s);
  expect((await s.state(id(1),code(1))).state).toBe('confirmed');
  expect((await s.health()).review).toBe(0);
});

it('older GAS can reject 50 before writing: the first 20 and later admissions drain in their original order',async()=>{
  const store=stub(),attempts=[],saved=[];
  const clock=vi.spyOn(Date,'now').mockReturnValue(at);
  for(let i=1;i<=51;i++) await store.accept(id(i),order(i),false,at+i);
  onBatch=entries=>{
    attempts.push(entries.length);
    if(entries.length>20) return Response.json({ok:false,message:'fes_input'});
    const out=confirmed(entries,saved.length);saved.push(...entries.map(e=>e.code));return Response.json(out);
  };
  for(let i=0;i<3;i++) {clock.mockReturnValue(at+400+i*100);await runDurableObjectAlarm(store);}
  expect(attempts).toEqual([50,20,20,11]);expect(saved).toEqual(Array.from({length:51},(_,i)=>code(i+1)));
  expect((await store.health()).pending).toBe(0);
});
it('reads a complete sibling history only when every confirmed receipt still belongs to that owner, venue and scope',async()=>{
  const store=stub(),venue='b/tsuruse',uid=id(1),input=order(1);
  let ids=[];
  onBatch=entries=>{
    const result=confirmed(entries,ids.length);
    for(const r of result.results) {
      ids.push(r.id);r.receiptIds=[...ids];r.receipt={to:uid,route:venue,id:r.id,channelId:'1234567890',
        ledgerRoute:venue,ledgerKey:'key-'+r.id,retryKey:crypto.randomUUID(),text:'family receipt'};
    }
    return Response.json(result);
  };
  const clock=vi.spyOn(Date,'now').mockReturnValue(at);
  await store.accept(uid,input,false,at);await runDurableObjectAlarm(store);
  const second=order(2);second.additional=true;second.order.children[0].name+='二';
  await store.accept(uid,second,false,at+1);await runDurableObjectAlarm(store);
  expect((await store.cachedReceipts(uid,venue,undefined,false)).receipts.map(r=>r.id)).toEqual(ids);
  expect(await store.cachedReceipts(id(2),venue,ids[0],false)).toBeNull();
  expect((await store.cachedReceipts(uid,'b/meiho',ids[0],false)).receipts).toEqual([]);
  expect(await store.cachedReceipts(uid,venue,ids[0],true)).toBeNull();
  await store.queueSentMarks([{marks:[{id:ids[0],route:venue,retryKey:'key-'+ids[0],transport:'reply-only'}]}]);
  expect(await store.cachedReceipts(uid,venue,undefined,false)).toBeNull();
  clock.mockReturnValue(at+900001);await runDurableObjectAlarm(store);
  expect(await store.cachedReceipts(uid,venue,ids[1],false)).toBeNull();
  await runInDurableObject(store,async(_,s)=>expect((await s.storage.list({prefix:'receipt:'})).size).toBe(0));
});
it('a failed ledger mark waits, the next registration receives priority, and accumulated marks flush once in a group',async()=>{
  const store=stub(),clock=vi.spyOn(Date,'now').mockReturnValue(at);
  const groups=Array.from({length:32},(_,i)=>({marks:[{id:'GF27-'+String(i+1).padStart(3,'0'),route:'b/tsuruse',retryKey:'key'+i,transport:'reply-only'}]}));
  const marks=[];let fail=true;
  origin.mockImplementation(async(_,opts)=>{
    const p=JSON.parse(opts.body);
    if(p.source==='grand_fes_intake_seed')return Response.json({ok:true,owners:[],lastNumber:32});
    if(p.source==='grand_fes_confirm_batch')return Response.json(confirmed(p.entries,32));
    marks.push(p.entries.length);if(fail)throw Error('marks unavailable');
    return Response.json({ok:true,receipts:p.entries});
  });
  await store.queueSentMarks(groups);await runDurableObjectAlarm(store);expect(marks).toEqual([32]);
  clock.mockReturnValue(at+1000);await store.accept(id(33),order(33),false,at+1000);
  await runDurableObjectAlarm(store);expect((await store.state(id(33),code(33))).id).toBe('GF27-033');
  expect((await store.health()).markBacklog).toBe(32);fail=false;clock.mockReturnValue(at+40000);
  await runDurableObjectAlarm(store);expect(marks).toEqual([32,32]);expect((await store.health()).markBacklog).toBe(0);
});

it('after repeated congested ledger calls even an early maintenance alarm preserves the 2–15 second retry delay',async()=>{
  const s=stub(),clock=vi.spyOn(Date,'now').mockReturnValue(at);
  await s.accept(id(1),order(1),false,at);
  const attempts=[];
  onBatch=()=>{
    attempts.push(Date.now());
    if(attempts.length<=5)return new Response(null,{status:attempts.length%2?429:503});
    if(attempts.length===6)throw new DOMException('Timeout','AbortError');
    return Response.json(confirmed([{code:code(1)}]));
  };
  let now=at;
  for(const delay of [2000,4000,8000,15000,15000,15000]) {
    await runDurableObjectAlarm(s);
    const scheduled=await runInDurableObject(s,(_,ctx)=>ctx.storage.getAlarm());
    expect(scheduled-now).toBe(delay);
    const count=attempts.length;
    clock.mockReturnValue(now+100);
    await runDurableObjectAlarm(s);
    expect(attempts).toHaveLength(count);
    now=scheduled;clock.mockReturnValue(now);
  }
  await runDurableObjectAlarm(s);expect((await s.health()).pending).toBe(0);
});
