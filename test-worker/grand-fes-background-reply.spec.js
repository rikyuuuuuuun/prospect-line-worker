import {env,exports} from 'cloudflare:workers';
import {reset,runInDurableObject,runDurableObjectAlarm} from 'cloudflare:test';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';
import {consumeLineWebhookBatch_} from '../src/index.js';
import {contracts} from '../fixtures/grand-fes-order-contract.mjs';
import {draftObject} from '../src/grand-fes-background-reply.js';

// workerd schedules alarms against wall time even when Date.now is mocked.
const time=Math.max(Date.parse('2026-12-20T12:01:00+09:00'),Date.now()+86400000);
const user='U'+'1'.repeat(32),code='b'.repeat(32),route='b/tsuruse',editor='a'.repeat(32);
const mirrorTasks=[];
const trigger='グランドフェスに申し込みました',ctx={exports,waitUntil(p){mirrorTasks.push(p);}};
const queue=[];
const auth={...env,LINE_WEBHOOK_MODE:'sync',LINE_SECRET_B_MEIHO:'other-secret',GRAND_FES_RECEIPTS:{send:async q=>queue.push(q)}};
const post=(path,body,headers={})=>worker.fetch(new Request('https://mock.invalid/'+path,{method:'POST',body:JSON.stringify(body),headers}),auth,ctx);
async function hook({venue=route,who=user,secret=auth.LINE_SECRET_B_TSURUSE,id='event1',at=Date.now(),type='user',text=trigger}={}) {
  const body={events:[{type:'message',source:{type,userId:who},webhookEventId:id,replyToken:'token-'+id,timestamp:at,message:{type:'text',text}}]};
  const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify(body)));
  return post('line/'+venue,body,{'x-line-signature':btoa(String.fromCharCode(...new Uint8Array(sig)))});
}
afterEach(async()=>{await Promise.all(mirrorTasks.splice(0));queue.length=0;vi.restoreAllMocks();await reset();});
async function setup({cached=false}={}) {
  const sent=[],batches=[],marks=[],lookups=[],issued=new Map();
  const clock=vi.spyOn(Date,'now').mockReturnValue(time);
  function row(id){return {id,text:'【GRAND FES 2027　申込控え】\n受付番号 '+id,to:user,route,channelId:'1234567890',
    retryKey:'00000000-0000-4000-8000-000000000001',ledgerRoute:route,ledgerKey:'ledger-'+id};}
  vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if(String(url).endsWith('/oauth2/v2.1/verify')) return Response.json({sub:user,aud:env.LINE_LOGIN_CHANNEL_ID});
    if(String(url).endsWith('/oauth2/v3/token')) return Response.json({access_token:'fixture'});
    const p=JSON.parse(init.body);
    if(String(url).endsWith('/message/reply')) {sent.push(p);return Response.json({});}
    expect(new URL(url).hostname).toBe('gas.invalid');
    if(p.source==='grand_fes_intake_seed')return Response.json({ok:true,owners:[],lastNumber:0});
    if(p.source==='grand_fes_confirm_batch'){
      batches.push(...p.entries);
      const results=p.entries.map(e=>{
        const id='GF27-'+String(issued.size+1).padStart(3,'0');issued.set(e.code,id);
        return {code:e.code,state:'confirmed',id,...(cached?{receipt:row(id),receiptIds:[...issued.values()]}:{})};
      });
      return Response.json({ok:true,lastNumber:issued.size,receipts:[],results});
    }
    if(p.source==='grand_fes_requested_receipts') {
      lookups.push(p);return Response.json({ok:true,venueVerified:true,transport:'reply-only',receipts:[row(p.receiptId)]});
    }
    expect(p.source).toBe('grand_fes_receipts_mark');marks.push(...p.entries);return Response.json({ok:true,receipts:p.entries});
  });
  const session=await (await post('api/grand-fes/session',{idToken:'fixture'})).json();
  const body={user,identityProof:session.identityProof,editor,revision:1,code,order:contracts()[0].input,additional:true,venueLink:'f094a7128560eb60'};
  const review=await draftObject(ctx,false,user),ledger=exports.GrandFesIntake.getByName('grand-fes-2027:live');
  const prepare=async(payload=body)=>(await (await post('api/grand-fes/prepare-order',payload)).json());
  const submit=async(payload=body)=>(await (await post('api/grand-fes/order',payload)).json());
  const alarm=async(ref=review)=>runDurableObjectAlarm(ref);
  const tick=ms=>clock.mockReturnValue(time+ms);
  return {prepare,submit,body,sent,batches,marks,lookups,review,ledger,alarm,tick};
}
for(const cached of [true,false]) it('a single signed signal confirms after close; v61 fallback '+!cached,async()=>{
  const f=await setup({cached});expect((await f.prepare()).code).toBe(code);
  f.tick(10);expect((await hook({secret:'bad'})).status).toBe(401);
  await hook();await f.alarm();expect((await f.ledger.health()).pending).toBe(1);
  await f.submit();await f.alarm(f.ledger);await f.alarm();await hook();await f.alarm();
  expect(f.batches).toHaveLength(1);expect(f.sent).toHaveLength(1);expect(f.sent[0].replyToken).toBe('token-event1');
  expect(f.lookups).toHaveLength(cached?0:1);
  expect((await f.ledger.health()).markBacklog).toBe(1);
  expect(await f.ledger.cachedReceipts(user,route,'GF27-001',false)).toBeNull();
  f.tick(11000);await f.alarm(f.ledger);expect(f.marks).toHaveLength(1);expect((await f.ledger.health()).markBacklog).toBe(0);
});
it('other owners, other venues, expired reviews and handwritten text only take the venue-scoped keyword path',async()=>{
  const f=await setup();await f.prepare();f.tick(10);
  await hook({who:'U'+'2'.repeat(32)});await hook({venue:'b/meiho',secret:'other-secret',id:'wrong'});
  await hook({type:'room',id:'room'});await hook({type:'group',id:'group'});await hook({text:'グランドフェステストに申し込みました',id:'test'});
  expect(queue.map(q=>q.test)).toEqual([false,false,true]);expect((await f.ledger.health()).pending).toBe(0);
  f.tick(16*60000);await f.alarm();await hook({id:'hand'});
  expect(queue.at(-1).eventId).toBe('hand');
  await runInDurableObject(f.review,async(_,s)=>expect((await s.storage.list({prefix:'draft:'})).size).toBe(0));
  expect((await f.ledger.health()).pending).toBe(0);
});
it('edit tombstones prevent a delayed signal or late revision from committing a sibling',async()=>{
  const f=await setup();await f.prepare();f.tick(20);
  await f.prepare({...f.body,revision:2,discard:true});f.tick(30);
  const next={...f.body,revision:3,code:'c'.repeat(32)};
  expect((await f.prepare(next)).code).toBe(next.code);expect((await f.prepare()).available).toBe(false);
  f.tick(40);await hook({at:time+10});await f.alarm();expect((await f.ledger.health()).pending).toBe(0);
  await hook({id:'second'});await f.alarm();await f.alarm(f.ledger);await f.alarm();
  expect(f.batches.map(e=>e.code)).toEqual([next.code]);expect(f.sent).toHaveLength(1);
  await hook({id:'second',at:time+40});await f.alarm();expect(f.sent).toHaveLength(1);
});
it('a signal near two tabs never confirms a draft and a later HTTP submit does not commandeer that reply token',async()=>{
  const f=await setup();await f.prepare();f.tick(12);
  const next={...f.body,code:'c'.repeat(32),editor:'d'.repeat(32)};
  await f.prepare(next);f.tick(20);await hook();f.tick(35);await f.submit(next);
  await f.alarm(f.ledger);await f.alarm();
  expect(f.batches.map(e=>e.code)).toEqual([next.code]);expect(f.sent).toHaveLength(0);
  f.tick(40);await hook({at:time+20});await f.alarm();expect(f.sent).toHaveLength(0);expect((await f.ledger.health()).pending).toBe(0);
});
it('successive sibling applications receive their own confirmed IDs; a replay cannot start the next review',async()=>{
  const f=await setup({cached:true});await f.prepare();f.tick(5);await hook();await f.alarm();await f.alarm(f.ledger);await f.alarm();
  const second=structuredClone(f.body);second.revision=2;second.code='c'.repeat(32);second.order.children[0].name+='二';
  f.tick(10);await f.prepare(second);f.tick(15);await hook({at:time+5});await f.alarm();
  expect((await f.ledger.health()).pending).toBe(0);
  await hook({id:'event2'});await f.alarm();await f.alarm(f.ledger);await f.alarm();
  expect(f.sent.map(x=>[x.replyToken,x.messages[0].text.slice(-8)])).toEqual([['token-event1','GF27-001'],['token-event2','GF27-002']]);
});

it('a re-prepare does not extend the original 15 minutes or revive a previously used code',async()=>{
  const f=await setup();const first=await f.prepare();f.tick(899000);
  expect((await f.prepare()).until).toBe(first.until);
  f.tick(900001);await f.alarm();expect((await f.prepare()).available).toBe(false);
  await runInDurableObject(f.review,async(_,s)=>expect((await s.storage.list({prefix:'draft:'})).size).toBe(0));
});
it('a delayed click from an edited device cannot submit the other device’s only surviving draft',async()=>{
  const f=await setup();await f.prepare();f.tick(10);
  const other={...f.body,editor:'e'.repeat(32),code:'d'.repeat(32)};await f.prepare(other);
  f.tick(25);await f.prepare({...f.body,revision:2,discard:true});f.tick(30);
  await hook({at:time+20});await f.alarm();expect((await f.ledger.health()).pending).toBe(0);expect(f.sent).toHaveLength(0);
});
it('an expired reply token leaves the saved application intact and records a single failed automatic receipt',async()=>{
  const f=await setup();await f.prepare();f.tick(5);await hook();await f.alarm();await f.alarm(f.ledger);
  f.tick(51000);await f.alarm();await f.alarm();expect(f.sent).toHaveLength(0);
  expect(f.batches).toHaveLength(1);expect((await f.ledger.health()).autoReplyFailures).toBe(1);
});

it('two already accepted devices with reversed unnumbered signals never return the other child’s receipt',async()=>{
  const f=await setup({cached:true});await f.prepare();f.tick(10);
  const next=structuredClone(f.body);next.code='c'.repeat(32);next.editor='d'.repeat(32);next.order.children[0].name+='二';
  await f.prepare(next);f.tick(20);await f.submit();f.tick(22);await f.submit(next);await f.alarm(f.ledger);
  f.tick(40);await hook({id:'second',at:time+30});await hook({id:'first',at:time+25});
  await f.alarm();expect(f.sent).toHaveLength(0);expect(f.batches).toHaveLength(2);
  const r=await f.ledger.cachedReceipts(user,route,undefined,false);expect(r.receipts.map(row=>row.id)).toEqual(['GF27-001','GF27-002']);
});

it('a handwritten signal recovers a failed enqueue; redelivery produces one staff entry and one free reply',async()=>{
  const venue='a/saitama-shibakawa',secret='test-secret',sent=[],eventId='manual-retry-001';
  const flags=[auth.ASSISTANT_ENABLED,auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA];
  auth.ASSISTANT_ENABLED='true';auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA=secret;
  vi.spyOn(Date,'now').mockReturnValue(time);
  vi.spyOn(auth.GRAND_FES_RECEIPTS,'send').mockRejectedValueOnce(Error('temporary queue delay'));
  vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if(String(url).endsWith('/oauth2/v3/token'))return Response.json({access_token:'mock-token'});
    const payload=JSON.parse(init.body);
    if(String(url).endsWith('/message/reply')) {sent.push(payload);return Response.json({});}
    expect(new URL(url).hostname).toBe('gas.invalid');expect(payload.source).toBe('grand_fes_requested_receipts');
    return Response.json({ok:true,venueVerified:true,transport:'reply-only',receipts:[
      {to:user,route:venue,id:'GF27-001',channelId:'1656472703',ledgerRoute:venue,ledgerKey:'mock-ledger',
       retryKey:crypto.randomUUID(),text:'【GRAND FES 2027　申込控え】\n受付番号 GF27-001'}]});
  });
  try {
    const emit=()=>hook({venue,secret,id:eventId});
    expect((await emit()).status).toBe(502);expect(queue).toHaveLength(0);
    expect((await emit()).status).toBe(200);expect((await emit()).status).toBe(200);
    await Promise.all(mirrorTasks.splice(0));
    const inbox=exports.AssistantInbox.getByName('prospect-a-team-inbox-v1');
    const records=(await inbox.list()).messages;expect(records).toHaveLength(1);expect(records[0].body).toBe(trigger);
    const items=queue.map(body=>({body,attempts:1,ack:vi.fn(),retry:vi.fn()}));
    await consumeLineWebhookBatch_({queue:'prospect-grand-fes-receipts',messages:items},auth,ctx);
    for(const m of items.filter(m=>m.retry.mock.calls.length)) await consumeLineWebhookBatch_({
      queue:'prospect-grand-fes-receipts',messages:[{...m,attempts:2}]},auth,ctx);
    expect(sent).toHaveLength(1);expect(sent[0].replyToken).toBe('token-'+eventId);
  } finally {[auth.ASSISTANT_ENABLED,auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA]=flags;}
});

it('K: pasted receipts preserve the parent’s cancellation in the A-team inbox without a GAS forward or reply',async()=>{
  const venue='a/saitama-shibakawa',secret='test-secret';
  const flags=[auth.ASSISTANT_ENABLED,auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA];
  auth.ASSISTANT_ENABLED='true';auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA=secret;
  const origin=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({ok:true}));
  try {
    const texts=['申込控え','実機テスト控え'].map(heading=>'【GRAND FES 2027　'+heading+'】\n申込内容\n駐車場をキャンセルしたいです');
    for(const [i,text] of texts.entries()) {
      const args={venue,secret,id:'receipt-cancel-00'+i,text};
      expect((await hook(args)).status).toBe(200);
      expect((await hook(args)).status).toBe(200);
    }
    await Promise.all(mirrorTasks.splice(0));
    const inbox=exports.AssistantInbox.getByName('prospect-a-team-inbox-v1');
    expect((await inbox.list()).messages.map(m=>m.body).sort()).toEqual(texts.sort());
    expect(queue).toEqual([]);expect(origin).not.toHaveBeenCalled();
  } finally {[auth.ASSISTANT_ENABLED,auth.LINE_SECRET_A_SAITAMA_SHIBAKAWA]=flags;}
});
