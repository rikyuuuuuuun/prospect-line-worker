import {env,exports} from 'cloudflare:workers';
import {runDurableObjectAlarm,runInDurableObject} from 'cloudflare:test';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';

const user='U'+'1'.repeat(32),other='U'+'2'.repeat(32),receiptId='GF27-001';
const route='b/tsuruse', secret='fixture-venue-secret';
const bindings={...env,LINE_SECRET_B_TSURUSE:secret,LINE_SECRET_B_MEIHO:'second-secret',LINE_WEBHOOK_MODE:'sync'};
const ctx={exports,waitUntil(){}};
const post=(path,body,headers={})=>worker.fetch(new Request('https://test.invalid/'+path,{
  method:'POST',headers,body:JSON.stringify(body)
}),bindings,ctx);
const action=async(name,body)=>{
  const {idToken,...data}=body;
  const auth=idToken ? await (await post('api/grand-fes/session',{idToken,clientVersion:2})).json() : {};
  return post('api/grand-fes/'+name,{user,clientVersion:2,identityProof:auth.identityProof,...data});
};

function upstream() {
  return vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if(String(url).endsWith('/oauth2/v2.1/verify')) return Response.json({sub:init.body.get('id_token')==='other'?other:user,aud:env.LINE_LOGIN_CHANNEL_ID});
    if(String(url).endsWith('/oauth2/v3/token')) return Response.json({access_token:'fixture-channel-token'});
    if(String(url)==='https://api.line.me/v2/bot/info') {
      expect(init.headers.Authorization).toBe('Bearer fixture-channel-token');
      return Response.json({basicId:'@test123'});
    }
    const query=JSON.parse(init.body);
    expect(query.source).toBe('grand_fes_venue_for_receipt');
    expect(query.test).toBe(false);
    return Response.json(query.user===user && query.receiptId===receiptId ? {ok:true,route,channelId:'1234567890'} : {ok:false});
  });
}
async function hook(text,who=user,venue=route,type='user',signingSecret=secret) {
  const body={events:[{type:'message',source:{type,userId:who},message:{type:'text',text}}]};
  const encoder=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',encoder.encode(signingSecret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const digest=await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify(body)));
  return post('line/'+venue,body,{'x-line-signature':btoa(String.fromCharCode(...new Uint8Array(digest)))});
}
afterEach(()=>vi.restoreAllMocks());

it('attests the same signed private venue conversation before allowing a single receipt post',async()=>{
  upstream();
  const auth={receiptId,idToken:'applicant'};
  const issued=await (await action('chat-proof',auth)).json();
  expect(issued.keyword).toBe('グランドフェス トーク確認 '+issued.challenge);
  const input={...auth,challenge:issued.challenge};
  const claim=async(data=input)=>(await (await action('chat-proof',data)).json()).verified;
  expect(await claim()).toBe(false);
  expect((await hook(issued.keyword,user,route,'user','bad')).status).toBe(401);
  expect((await hook(issued.keyword,other)).ok).toBe(true);
  expect((await hook(issued.keyword,user,'b/meiho','user','second-secret')).ok).toBe(true);
  expect((await hook(issued.keyword,user,route,'group')).ok).toBe(true);
  expect(await claim()).toBe(false);
  expect((await hook(issued.keyword)).ok).toBe(true);
  expect(await claim({...input,user:other,idToken:'other'})).toBe(false);
  expect(await claim({...input,receiptId:'GF27-002'})).toBe(false);
  const outcomes=await Promise.all([claim(),claim()]);
  expect(outcomes.sort()).toEqual([false,true]);
  expect((await hook(issued.keyword)).ok).toBe(true);
  expect(await claim()).toBe(false);
  const stub=exports.GrandFesIntake.getByName('grand-fes-2027:chat-proof:'+issued.challenge);
  await runDurableObjectAlarm(stub);
  await runInDurableObject(stub,async(_,state)=>{
    expect(await state.storage.get('chat-proof')).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it('rejects unauthenticated, unconfirmed and cross-environment receipts and expires a confirmed challenge',async()=>{
  upstream();
  const auth={receiptId,idToken:'applicant'};
  expect((await action('chat-proof',{receiptId})).status).toBe(401);
  expect((await action('chat-proof',{...auth,receiptId:'TEST-GF27-001'})).status).toBe(400);
  expect((await action('venue-chat',{...auth,user:other,idToken:'other'})).status).toBe(404);
  const issued=await (await action('chat-proof',auth)).json();
  expect((await hook(issued.keyword)).ok).toBe(true);
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+91000);
  expect(await (await action('chat-proof',{...auth,challenge:issued.challenge})).json()).toEqual({ok:true,verified:false});
});

it('opens the verified official account with a single application keyword and no personal details',async()=>{
  upstream();
  const data=await (await action('venue-chat',{receiptId,idToken:'applicant',route:'b/meiho',url:'https://untrusted.invalid'})).json();
  expect(data).toEqual({ok:true,keyword:'グランドフェス控え GF27-001',url:'https://line.me/R/oaMessage/%40test123/?'+encodeURIComponent('グランドフェス控え GF27-001')});
});
