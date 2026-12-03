import assert from 'node:assert/strict';
import test from 'node:test';
import {commitGrandFesBatch,deliverGrandFesBatch,grandFesKeyword} from '../src/grand-fes-queue.js';
import {handleVenueLine,relayVenueLine} from '../src/grand-fes-line.js';

const route='b/tsuruse',user='U'+'a'.repeat(32),env={SECRET:'fixture'},routes={[route]:{secretBinding:'SECRET'}};
const event=(text='グランドフェス控え')=>({type:'message',timestamp:Date.now(),webhookEventId:'fixture-01',replyToken:'fixture-reply',
  source:{type:'user',userId:user},message:{type:'text',text}});
const message=(body,attempts=1)=>({body,attempts,timestamp:new Date(),acked:0,retries:0,ack(){this.acked++;},retry(){this.retries++;}});
function fixture(t) {
  const records=[1,2].map(n=>({id:'GF27-00'+n,to:user,route,channelId:'2011408359',ledgerRoute:route,
    retryKey:crypto.randomUUID(),ledgerKey:crypto.randomUUID(),text:'【GRAND FES 2027　申込控え】\n受付番号 GF27-00'+n}));
  const calls={oauth:0,push:0,reply:0},marks=[],metrics=[],attempts=new Map();
  const store={async state(){return {state:'confirmed'};},async receiptCheckpoint(k,v) {
    if(v!==undefined) attempts.set(k,v);
    return attempts.get(k);
  },async deliveryMetric(...m){metrics.push(m);}};
  const ctx={exports:{GrandFesIntake:{getByName:()=>store}}};
  const settings={reply:200,push:200,error:'',failMark:false};
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    if(url.endsWith('/token')) {calls.oauth++;return Response.json({access_token:'test-token'});}
    if(url.endsWith('/message/reply')) {calls.reply++;assert.equal(JSON.parse(req.body).replyToken,'fixture-reply');
      if(settings.reply==='disconnect') throw Error('synthetic connection lost after sending');
      return new Response('{}',{status:settings.reply});}
    assert.ok(url.endsWith('/message/push'));calls.push++;
    return Response.json({message:settings.error},{status:settings.push});
  });
  async function forward(_env,_route,body) {
    const data=JSON.parse(body);
    if(data.source==='grand_fes_requested_receipts') return {ok:true,receipts:records};
    if(data.source==='grand_fes_receipts_read') return {ok:true,receipts:records.filter(r=>data.entries.some(e=>e.id===r.id))};
    assert.equal(data.source,data.entries.every(e=>e.monthly)?'grand_fes_receipts_hold':'grand_fes_receipts_mark');
    if(settings.failMark) throw Error('test ledger failure');
    marks.push(...data.entries);return {ok:true,receipts:data.entries};
  }
  const run=async(...msgs)=>deliverGrandFesBatch(msgs,env,routes,forward,ctx);
  return {records,calls,marks,metrics,settings,store,run};
}

test('only one exact direct-chat keyword is routed to the receipt queue',()=>{
  for(const phrase of ['グランドフェス控え','グランドフェステスト控え']) {
    const e=event(phrase),q=grandFesKeyword(route,[e]);
    assert.equal(q.user,user);assert.equal(q.test,phrase.includes('テスト'));
    for(const wrong of [[],[e,e],[{...e,source:{...e.source,type:'group'}}],[event(phrase+' ')],[event('申込控え')]]) {
      assert.equal(grandFesKeyword(route,wrong),null);
    }
  }
});

test('one keyword reply returns both family receipts; redelivery and lost ledger ack cause no second LINE message',async t=>{
  const f=fixture(t),m=message(grandFesKeyword(route,[event()]));
  f.settings.failMark=true;await f.run(m);assert.equal(m.retries,1);
  f.settings.failMark=false;await f.run(m);await f.run(m);
  assert.equal(f.calls.reply,1);assert.equal(f.calls.push,0);assert.equal(f.calls.oauth,1);
  assert.equal(m.acked,2);assert.equal(f.marks[0].retryKey,f.records[0].ledgerKey);
});

test('explicit rejected reply falls back to a push per receipt and obtains the venue token once',async t=>{
  const f=fixture(t),m=message(grandFesKeyword(route,[event()]));
  f.settings.reply=400;await f.run(m);await f.run(m);
  assert.deepEqual(f.calls,{oauth:1,reply:1,push:2});assert.equal(m.acked,2);
});

test('a keyword waiting longer than 50 seconds uses push; a queued order waits for its ledger receipt',async t=>{
  const f=fixture(t),m=message(grandFesKeyword(route,[{...event(),timestamp:Date.now()-51000}]));
  f.store.state=async()=>({state:'pending'});await f.run(m);
  assert.equal(f.calls.push,0);assert.equal(m.retries,1);
  f.store.state=async()=>({state:'confirmed'});await f.run(m);
  assert.deepEqual(f.calls,{oauth:1,reply:0,push:2});
});

test('an ambiguous reply is retried with its one-use token and escalates on the twentieth attempt instead of double-pushing',async t=>{
  const f=fixture(t),m=message(grandFesKeyword(route,[event()]));
  f.settings.reply='disconnect';await f.run(m);
  f.settings.reply=400;await f.run(m);
  m.body.at-=60000;m.attempts=20;await f.run(m);
  assert.equal(f.calls.reply,2);assert.equal(f.calls.push,0);assert.equal(m.acked,0);assert.equal(m.retries,3);
  assert.ok(f.metrics.some(([id,status])=>/^keyword-[a-f0-9]{32}$/.test(id) && status==='retry20'));
});

test('W1 monthly 429 stops sending even when the GAS mark fails; temporary 429 retries normally',async t=>{
  const f=fixture(t),m=message({id:f.records[0].id,route});
  f.settings.push=429;f.settings.error='You have reached your monthly limit.';f.settings.failMark=true;
  await f.run(m);assert.equal(m.retries,1);
  f.settings.failMark=false;await f.run(m);
  assert.equal(f.calls.push,1);assert.ok(f.marks[0].monthly);assert.equal(m.acked,1);
  assert.ok(f.metrics.some(([id,k])=>id===m.body.id && k==='monthly'));
  const second=message({id:f.records[1].id,route},20);
  f.settings.error='Too Many Requests';await f.run(second);assert.equal(second.retries,1);
  assert.ok(f.metrics.some(([id,k])=>id===second.body.id && k==='retry20'));
  f.settings.push=200;await f.run(second);assert.equal(second.acked,1);
  assert.ok(f.metrics.some(([id,k])=>id===second.body.id && k==='complete'));
});

test('W2 failed batch retains every entry and emits safe structured metrics',async t=>{
  const logs=[];
  t.mock.method(console,'warn',s=>logs.push(JSON.parse(s)));
  const m=message({at:Date.now()},2);
  await commitGrandFesBatch([{message:m,entry:{route:null,user,code:'a'.repeat(32)}}],env,async()=>{throw Error(user);});
  assert.equal(m.retries,1);assert.equal(m.acked,0);assert.equal(logs[0].count,1);
  assert.equal(logs[0].result,'retry');assert.equal(logs[0].attempts,2);assert.ok(Number.isFinite(logs[0].ms));
  assert.ok(!JSON.stringify(logs).includes(user));
});

test('v60 cannot accidentally mark a monthly-limit receipt as sent; recovery only retries the new ledger action',async t=>{
  const f=fixture(t),r=f.records[0],m=message({id:r.id,route});
  const calls=[],ctx={exports:{GrandFesIntake:{getByName:()=>f.store}}};
  let upgraded=false;
  const forward=async(_env,_route,body)=>{
    const req=JSON.parse(body);calls.push(req.source);
    if(req.source==='grand_fes_receipts_read') return {ok:true,receipts:[r]};
    assert.equal(req.source,'grand_fes_receipts_hold');
    return upgraded?{ok:true,receipts:[{id:r.id}]}:{ok:true,processed:0};
  };
  f.settings.push=429;f.settings.error='You have reached your monthly limit.';
  await deliverGrandFesBatch([m],env,routes,forward,ctx);assert.equal(m.retries,1);
  upgraded=true;await deliverGrandFesBatch([m],env,routes,forward,ctx);
  assert.equal(m.acked,1);assert.equal(f.calls.push,1);assert.ok(!calls.includes('grand_fes_receipts_mark'));
});

test('old/mixed-envelope relay shares the persisted monthly stop with queued delivery',async t=>{
  const f=fixture(t),r=f.records[0];
  const forward=async()=>({...r,ok:true});
  f.settings.push=429;f.settings.error='You have reached your monthly limit.';
  for(let i=0;i<2;i++) assert.equal((await relayVenueLine('send',r,env,routes,forward,f.store)).state,'monthly');
  assert.equal(f.calls.push,1);
});

test('editor status reads quota and consumption with one token and no outbound messages',async t=>{
  const endpoints=[];
  t.mock.method(globalThis,'fetch',async url=>{
    endpoints.push(url);
    if(url.endsWith('/token')) return Response.json({access_token:'test-token'});
    if(url.endsWith('/endpoint')) return Response.json({active:true,endpoint:'https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+route});
    if(url.endsWith('/quota')) return Response.json({type:'limited',value:200});
    assert.ok(url.endsWith('/consumption'));return Response.json({totalUsage:89});
  });
  const result=await handleVenueLine('status',{route,channelId:'2011408359',includeQuota:true},env,routes);
  assert.deepEqual(result.quota,{type:'limited',limit:200,used:89,remaining:111});assert.equal(endpoints.length,4);
});
