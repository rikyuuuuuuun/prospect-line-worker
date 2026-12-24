import {env,exports} from 'cloudflare:workers';
import {reset,runInDurableObject,runDurableObjectAlarm} from 'cloudflare:test';
import {afterEach,expect,inject,it,vi} from 'vitest';
import worker from '../src/worker.js';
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

for(const scenario of ['A','B','C','J']) it('reopen audit '+scenario+' uses the actual review and final button',async()=>{
  const f=await setup({cached:true});
  const stale=scenario==='J';
  const trace=inject(stale?'stalePage':'reopenedPage');
  expect(trace.prepares.map(p=>Boolean(p.discard))).toEqual([false,true,false]);
  const [old,discard,fresh]=trace.prepares;
  expect(discard.editor).toBe(old.editor);expect(discard.revision).toBe(old.revision+1);
  expect(fresh.editor).not.toBe(old.editor);
  const selected=stale?old:fresh;
  expect(trace.order.code).toBe(selected.code);
  expect(trace.messages).toEqual(stale?[]:[trigger]);
  const authInput=p=>({...p,user,identityProof:f.body.identityProof});
  for(const [i,p] of trace.prepares.entries()){
    f.tick([0,60000,60200][i]);const result=await f.prepare(authInput(p));
    expect(result.ok).toBe(true);if(!p.discard) expect(result.code).toBe(p.code);
  }
  f.tick(70000);
  if(scenario==='A') await f.submit(authInput(trace.order));
  for(const text of trace.messages) expect((await hook({text,at:time+(scenario==='A'?70000:69900)})).status).toBe(200);
  f.tick(70300);
  if(scenario==='B' || stale) await f.submit(authInput(trace.order));
  // C drops the browser's entire order request; only the signed marker survives.
  await f.alarm();await f.alarm(f.ledger);f.tick(72000);await f.alarm();
  expect(f.batches.map(b=>b.code)).toEqual([selected.code]);
  expect(f.batches[0].order.children[0].name).toBe(selected.order.children[0].name);
  expect(f.sent.map(m=>m.replyToken)).toEqual(stale?[]:['token-event1']);
  expect(queue).toHaveLength(0);expect((await f.ledger.health()).pending).toBe(0);
});
it('audit E: a LINE timestamp before review cannot confirm an order',async()=>{
  const f=await setup();await f.prepare();f.tick(800);
  await hook({at:time-200});await f.alarm();
  expect(queue).toHaveLength(1);expect((await f.ledger.health()).pending).toBe(0);
});
it('audit G/H: one typed marker can claim one active review; after confirmation it is a keyword',async()=>{
  const f=await setup({cached:true});await f.prepare();f.tick(300000);
  await hook({at:time+299900});await f.alarm();await f.alarm(f.ledger);f.tick(302000);await f.alarm();
  expect(f.batches.map(b=>b.code)).toEqual([code]);expect(f.sent).toHaveLength(1);
  await hook({id:'hand'});await f.alarm();expect(queue.map(q=>q.eventId)).toEqual(['hand']);
  expect(f.batches).toHaveLength(1);
});
