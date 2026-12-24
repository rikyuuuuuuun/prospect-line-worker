import {env,exports} from 'cloudflare:workers';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';
const user='U'+'1'.repeat(32);
const post=(action,body,bindings=env)=>worker.fetch(new Request('https://fixture.invalid/api/grand-fes/'+action,{
  method:'POST',body:JSON.stringify(body)}),bindings,{exports:{GrandFesIntake:{getByName:()=>({state:async()=>({state:'missing'})})}}});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
it('the HTTP order endpoint acknowledges durable storage, preserves validation errors and exposes owner state',async()=>{
  const real=async(action,body)=>worker.fetch(new Request('https://fixture.invalid/api/grand-fes/'+action,{method:'POST',body:JSON.stringify(body)}),env,{exports});
  // workerd schedules alarms against wall time even when Date.now is mocked.
  const now=Math.max(Date.parse('2026-12-20T12:01:00+09:00'),Date.now()+86400000);
  vi.spyOn(Date,'now').mockReturnValue(now);
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if(String(url).includes('oauth2')) return Response.json({sub:user,aud:env.LINE_LOGIN_CHANNEL_ID});
    expect(JSON.parse(init.body).source).toBe('grand_fes_intake_seed');
    return Response.json({ok:true,lastNumber:0,owners:[]});
  });
  const {identityProof}=await (await real('session',{idToken:'fixture',clientVersion:2})).json();
  const auth={user,clientVersion:2,identityProof}, code='7'.repeat(32);
  const order={children:[{name:'fixture',kana:'テスト',gender:'男',grade:'年少',ticket:'none'}],phone:'09000000000',extra:{arena:0,festival:0},parking:true};
  const submit=()=>real('order',{...auth,code,order});
  expect((await (await submit()).json()).state).toBe('pending');
  expect((await (await submit()).json()).code).toBe(code);
  expect((await (await real('state',{...auth,code})).json()).state).toBe('pending');
  order.phone='invalid';
  const invalid=await submit();expect(invalid.status).toBe(400);expect((await invalid.json()).message).toBe('fes_phone');
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('one LINE verification covers six hours for the same applicant, event and environment',async()=>{
  const start=Date.now();
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({sub:user,aud:env.LINE_LOGIN_CHANNEL_ID}));
  const token=(await (await post('session',{idToken:'fixture',clientVersion:2})).json()).identityProof;
  const state=extra=>post('state',{clientVersion:2,user,identityProof:token,...extra});
  vi.spyOn(Date,'now').mockReturnValue(start+3600001);
  expect((await state({})).status).toBe(200);
  expect((await state({user:'U'+'2'.repeat(32)})).status).toBe(401);
  expect((await state({identityProof:{...token,payload:token.payload+' '}})).status).toBe(401);
  const invite='af'.repeat(24);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(invite))),b=>b.toString(16).padStart(2,'0')).join('');
  expect((await post('state',{clientVersion:2,user,identityProof:token,rehearsalInvite:invite},{...env,GRAND_FES_REHEARSAL_INVITE_HASH:hash})).status).toBe(401);
  vi.spyOn(Date,'now').mockReturnValue(start+21610000);
  expect((await state({})).status).toBe(401);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
