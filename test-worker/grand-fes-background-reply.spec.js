import {env,exports} from 'cloudflare:workers';
import {reset,runInDurableObject,runDurableObjectAlarm} from 'cloudflare:test';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';
import {contracts} from '../fixtures/grand-fes-order-contract.mjs';

const time=Date.parse('2026-12-20T12:01:00+09:00');
const user='U'+'1'.repeat(32),code='b'.repeat(32),route='b/tsuruse';
const trigger='グランドフェス 申込受付\n照合番号 '+code+'\n控えが届かない場合は、会場の公式LINEで「グランドフェス控え」と送ってください。';
const auth={...env,LINE_WEBHOOK_MODE:'sync',LINE_SECRET_B_MEIHO:'other-secret'};
const url='https://fixture.invalid/';
const post=(path,body,headers={})=>worker.fetch(new Request(url+path,{method:'POST',body:JSON.stringify(body),headers}),auth,{exports,waitUntil(){}});
async function hook(venue,who=user,secret=auth.LINE_SECRET_B_TSURUSE) {
  const body={events:[{type:'message',source:{type:'user',userId:who},webhookEventId:'event1',replyToken:'fixture-reply',
    timestamp:time,message:{type:'text',text:trigger}}]};
  const enc=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify(body)));
  return post('line/'+venue,body,{'x-line-signature':btoa(String.fromCharCode(...new Uint8Array(sig)))});
}
afterEach(async()=>{vi.restoreAllMocks();await reset();});
it('discards an abandoned review without registering a child or holding parking',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(time);
  const draft=exports.GrandFesIntake.getByName('grand-fes-2027:submit-reply:test:'+code);
  const ledger=exports.GrandFesIntake.getByName('grand-fes-2027:rehearsal');
  await draft.prepareReplyDraft(user,true,{code,order:contracts()[0].input,additional:true});
  clock.mockReturnValue(time+16*60000);
  await runDurableObjectAlarm(draft);
  expect((await ledger.health()).pending).toBe(0);
  await runInDurableObject(draft,async(_,ctx)=>expect(await ctx.storage.get('reply-order')).toBeUndefined());
});
for(const scenario of ['closed','forwarded','expired']) it('background receipt with the browser gone: '+scenario,async()=>{
  const sent=[],batches=[],marks=[];
  const clock=vi.spyOn(Date,'now').mockReturnValue(time);
  const text='【GRAND FES 2027　申込控え】\n受付番号　GF27-001\n参加券2枚\n駐車場1台確保';
  vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if(String(url).endsWith('/oauth2/v2.1/verify')) return Response.json({sub:user,aud:env.LINE_LOGIN_CHANNEL_ID});
    if(String(url).endsWith('/oauth2/v3/token')) return Response.json({access_token:'fixture-token'});
    const b=JSON.parse(init.body);
    if(String(url)==='https://api.line.me/v2/bot/message/reply') {sent.push(b);return Response.json({});}
    expect(new URL(url).hostname).toBe('gas.invalid');
    if(b.source==='grand_fes_intake_seed')return Response.json({ok:true,owners:[],lastNumber:0});
    if(b.source==='grand_fes_confirm_batch'){
      batches.push(b.entries);return Response.json({ok:true,lastNumber:1,receipts:[],results:[{state:'confirmed',id:'GF27-001',code}]});
    }
    if(b.source==='grand_fes_requested_receipts') {
      expect(b.receiptId).toBe('GF27-001');expect(b.user).toBe(user);
      return Response.json({ok:true,venueVerified:true,transport:'reply-only',receipts:scenario==='forwarded'?[]:[
        {id:b.receiptId,text,to:user,route,channelId:'1234567890',retryKey:'00000000-0000-4000-8000-000000000001',ledgerRoute:route,ledgerKey:'fixture-key'}]});
    }
    expect(b.source).toBe('grand_fes_receipts_mark');marks.push(b.entries);return Response.json({ok:true,receipts:b.entries});
  });
  const session=await (await post('api/grand-fes/session',{idToken:'fixture'})).json();
  const body={user,identityProof:session.identityProof,code,order:contracts()[0].input,additional:true,venueLink:'a'.repeat(16)};
  const draft=exports.GrandFesIntake.getByName('grand-fes-2027:submit-reply:live:'+code);
  const ledger=exports.GrandFesIntake.getByName('grand-fes-2027:live');
  expect((await (await post('api/grand-fes/prepare-order',body)).json()).code).toBe(code);
  expect((await ledger.health()).pending).toBe(0);
  expect((await hook(route,user,'wrong')).status).toBe(401);
  expect((await hook(route,'U'+'2'.repeat(32))).ok).toBe(true);
  await runInDurableObject(draft,async(_,ctx)=>expect((await ctx.storage.get('reply-order')).event).toBeUndefined());
  const deliver=()=>scenario==='forwarded'?hook('b/meiho',user,'other-secret'):hook(route);
  expect((await deliver()).ok).toBe(true);
  // No browser /order POST or polling at all. Only the signed webhook and the alarms run.
  await runDurableObjectAlarm(draft);
  expect((await ledger.health()).pending).toBe(1);
  if(scenario==='closed') expect((await (await post('api/grand-fes/order',body)).json()).code).toBe(code);
  await runDurableObjectAlarm(ledger);
  if(scenario==='expired') clock.mockReturnValue(time+60000);
  await runDurableObjectAlarm(draft);
  if(scenario==='closed') {
    await deliver();await runDurableObjectAlarm(draft);
    expect(sent).toEqual([{replyToken:'fixture-reply',messages:[{type:'text',text}]}]);expect(marks).toHaveLength(1);
  } else expect(sent).toHaveLength(0);
  expect(batches.flat()).toHaveLength(1);
  await runInDurableObject(draft,async(_,ctx)=>expect(await ctx.storage.get('reply-order')).toBeUndefined());
});
