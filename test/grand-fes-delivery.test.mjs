import assert from 'node:assert/strict';
import test from 'node:test';
import {commitGrandFesBatch,deliverGrandFesBatch,grandFesKeyword} from '../src/grand-fes-queue.js';
import {handleVenueLine} from '../src/grand-fes-line.js';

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
  },async cachedReceipts(){return null;},
    async claimKeyword(key,token,items) {
      if(attempts.has('lock:'+key))return 'busy';
      attempts.set('lock:'+key,items);return 'claimed';
    },
    async finishKeyword(key,state) {
      if(state==='sent') attempts.set('marks:'+key,attempts.get('lock:'+key));
      attempts.delete('lock:'+key);attempts.set(key,state);
    },
    async queueSentMarks(groups) {
      if(settings.failMark) throw Error('test ledger failure');
      for(const {eventKey} of groups) {
        marks.push(...attempts.get('marks:'+eventKey));attempts.set(eventKey,'done');
      }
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
    if(data.source==='grand_fes_requested_receipts') {
      assert.equal(data.transport,'reply-only');
      if(settings.legacy) return {ok:true,processed:0};
      return {ok:true,receipts:records,pending:settings.pending,
        ...(settings.lookupContract??{transport:'reply-only',venueVerified:true})};
    }
    assert.ok(data.entries.every(e=>e.transport==='reply-only'));
    assert.equal(data.source,data.entries.every(e=>e.monthly)?'grand_fes_receipts_hold':'grand_fes_receipts_mark');
    if(settings.failMark) throw Error('test ledger failure');
    marks.push(...data.entries);return {ok:true,receipts:data.entries};
  }
  const run=async(...msgs)=>deliverGrandFesBatch(msgs,env,routes,forward,ctx);
  return {records,calls,marks,metrics,settings,store,run,ctx,forward};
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
  assert.equal(m.acked,2);assert.deepEqual(new Set(f.marks.map(m=>m.retryKey)),new Set(f.records.map(r=>r.ledgerKey)));
});

test('an expired, absent, rejected or uncertain token never falls back to push',async t=>{
  const f=fixture(t);
  for(const [i,scenario] of ['expired','missing','400','disconnect'].entries()) {
    const q=grandFesKeyword(route,[{...event(),webhookEventId:'request-'+i}]);
    if(scenario==='expired') q.at-=50001;
    if(scenario==='missing') delete q.replyToken;
    if(scenario==='400') f.settings.reply=400;
    if(scenario==='disconnect') f.settings.reply='disconnect';
    const m=message(q,5);await f.run(m);assert.equal(m.acked,1);assert.equal(m.retries,0);
  }
  assert.equal(f.calls.reply,2);assert.equal(f.calls.push,0);assert.equal(f.marks.length,0);
});

test('temporary errors may repeat only a still-valid free reply, and stop after five attempts',async t=>{
  const f=fixture(t),q=grandFesKeyword(route,[event()]);f.settings.reply=429;
  for(let n=1;n<=5;n++){const m=message(q,n);await f.run(m);assert.equal(m.retries,n<5?1:0);assert.equal(m.acked,n===5?1:0);}
  assert.equal(f.calls.push,0);assert.equal(f.marks.length,0);
});

test('signed number requests return and mark only that owner’s selected receipt; incompatible GAS is not asked to send',async t=>{
  const f=fixture(t);
  const q=grandFesKeyword(route,[event('グランドフェス控え GF27-002')]);
  assert.equal(q.id,'GF27-002');
  assert.equal(grandFesKeyword(route,[event('グランドフェステスト控え GF27-002')]),null);
  const m=message(q);await f.run(m);assert.equal(f.marks.length,1);assert.equal(f.marks[0].id,'GF27-002');assert.equal(f.calls.reply,1);
  f.settings.legacy=true;const old=message({...q,eventId:'other'});await f.run(old);
  assert.equal(f.calls.reply,1);assert.equal(f.calls.push,0);assert.equal(old.acked,1);
  f.settings.legacy=false;f.records[1].to='U'+'b'.repeat(32);const wrong=message({...q,eventId:'different'});
  await f.run(wrong);assert.equal(f.calls.reply,1);assert.equal(wrong.acked,1);
});

test('an uncommitted order waits briefly while the token is valid; old push jobs perform no lookup or LINE send',async t=>{
  const f=fixture(t),q=grandFesKeyword(route,[event()]);f.records.length=0;f.store.state=async()=>({state:'pending'});
  const m=message(q);await f.run(m);assert.equal(m.retries,1);
  m.body.at-=50001;await f.run(m);assert.equal(m.acked,1);
  const obsolete=message({id:'GF27-001',route});await f.run(obsolete);assert.equal(obsolete.acked,1);
  assert.deepEqual(f.calls,{oauth:0,reply:0,push:0});
});

test('a legacy gateway can return matching recipient, venue label and full text without verifying the origin; none may be sent',async t=>{
  const f=fixture(t);
  for(const [i,contract] of [{},{transport:'reply-only'},{venueVerified:true},{transport:'reply-only',venueVerified:'true'},{transport:'push',venueVerified:true}].entries()) {
    f.settings.lookupContract=contract;
    for(const text of ['グランドフェス控え','グランドフェス控え GF27-001']) {
      const q=grandFesKeyword(route,[{...event(text),webhookEventId:'legacy-'+i+(text.includes('001')?'-one':'-all')}]);
      const m=message(q);await f.run(m);assert.equal(m.acked,1);assert.equal(m.retries,0);
    }
  }
  assert.deepEqual(f.calls,{oauth:0,reply:0,push:0});assert.equal(f.marks.length,0);
});

test('a confirmed receipt replies immediately even while another sibling is pending or the status store is unavailable',async t=>{
  const f=fixture(t);
  f.store.state=async()=>{throw Error('sibling status unavailable');};
  for(const [i,text] of ['グランドフェス控え GF27-002','グランドフェス控え'].entries()){
    f.settings.pending=i===0;
    const q=grandFesKeyword(route,[{...event(text),webhookEventId:'pending-sibling-'+i}]);
    const m=message(q);await f.run(m);
    assert.equal(m.acked,1);assert.equal(m.retries,0);assert.equal(f.calls.reply,i+1);
  }
  assert.deepEqual(f.marks.map(mark=>mark.id),['GF27-002','GF27-002','GF27-001']);
  assert.equal(f.calls.push,0);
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

test('all ten keyword requests can start before any lookup finishes, and one failure leaves the other nine acknowledged',async t=>{
  const f=fixture(t),wait=Promise.withResolvers(),all=Promise.withResolvers();
  let active=0,peak=0;
  const forward=async (...args)=>{
    active++;peak=Math.max(peak,active);if(active===10)all.resolve();await wait.promise;active--;
    if(JSON.parse(args[2]).eventId==='parallel-4') throw Error('one failed lookup');
    return f.forward(...args);
  };
  const requests=Array.from({length:10},(_,i)=>message(grandFesKeyword(route,[{...event(),webhookEventId:'parallel-'+i}])));
  const running=deliverGrandFesBatch(requests,env,routes,forward,f.ctx);
  await all.promise;wait.resolve();await running;
  assert.equal(peak,10);assert.equal(f.calls.reply,9);assert.equal(f.calls.push,0);
  assert.equal(requests.filter(m=>m.acked).length,9);assert.equal(requests[4].retries,1);
});
