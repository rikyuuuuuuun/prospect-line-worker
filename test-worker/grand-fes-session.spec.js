import {env} from 'cloudflare:workers';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';
const user='U'+'1'.repeat(32);
const post=(action,body,bindings=env)=>worker.fetch(new Request('https://fixture.invalid/api/grand-fes/'+action,{
  method:'POST',body:JSON.stringify(body)}),bindings,{exports:{GrandFesIntake:{getByName:()=>({state:async()=>({state:'missing'})})}}});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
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
