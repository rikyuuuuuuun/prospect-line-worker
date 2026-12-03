import {env,exports} from 'cloudflare:workers';
import {reset} from 'cloudflare:test';
import {afterEach,expect,it,vi} from 'vitest';
import worker from '../src/worker.js';
import {screenFesGas} from '../src/grand-fes-intake.js';

const gate=()=>exports.GrandFesIntake.getByName('grand-fes-2027:screen-reads');
afterEach(async()=>{vi.restoreAllMocks();await reset();});
it('all application screens share fifteen durable leases, while order, state and legacy submission bypass the read pool',async()=>{
  const at=Date.parse('2026-12-20T12:01:00+09:00'),user='U'+'1'.repeat(32),code='b'.repeat(32);
  vi.spyOn(Date,'now').mockReturnValue(at);
  const store=gate(),ids=Array.from({length:15},()=>crypto.randomUUID());
  expect((await Promise.all(ids.map(id=>store.openScreenRead(id)))).every(Boolean)).toBe(true);
  const actions=[];
  vi.spyOn(globalThis,'fetch').mockImplementation(async(url,opts)=>{
    if(String(url).includes('oauth2'))return Response.json({sub:user,aud:env.LINE_LOGIN_CHANNEL_ID});
    const q=JSON.parse(opts.body);actions.push(q.source);
    if(q.source==='grand_fes_intake_seed')return Response.json({ok:true,lastNumber:0,owners:[]});
    if(q.source==='grand_fes_submit')return Response.json({ok:true,confirmationCode:code});
    return Response.json({ok:true,window:{state:'open'}});
  });
  const post=(action,extra={})=>worker.fetch(new Request('https://mock.invalid/api/grand-fes/'+action,{
    method:'POST',body:JSON.stringify({idToken:'test',...extra})}),env,{exports});
  for(const action of ['form','receipt','parking','venue-chat','chat-proof']) {
    const r=await post(action,{receiptId:'GF27-001'});expect(r.status).toBe(503);expect((await r.json()).message).toBe('fes_unavailable');
  }
  expect(actions).toEqual([]);
  expect((await post('state')).status).toBe(200);
  expect((await post('submit')).status).toBe(200);
  const order={children:[{name:'架空',kana:'カクウ',gender:'男',grade:'年少',ticket:'none'}],phone:'09000000000',
    extra:{arena:0,festival:0},parking:false};
  expect((await post('order',{code,order,additional:false})).status).toBe(200);
  expect(actions).toEqual(['grand_fes_intake_seed','grand_fes_submit']);
  await store.closeScreenRead(ids[0]);expect((await post('form')).status).toBe(200);
});
it('an abandoned lease expires after 26 seconds and a late close cannot release another reader',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(1000000),s=gate();
  const old=Array.from({length:15},()=>crypto.randomUUID());
  await Promise.all(old.map(id=>s.openScreenRead(id)));
  clock.mockReturnValue(1025999);expect(await s.openScreenRead('before')).toBe(false);
  clock.mockReturnValue(1026000);
  await Promise.all(Array.from({length:15},(_,i)=>s.openScreenRead('next-'+i)));
  await s.closeScreenRead(old[0]);expect(await s.openScreenRead('overflow')).toBe(false);
});
it('a disconnected screen holds its lease until the running GAS request settles, and releases it even on upstream failure',async()=>{
  const s=gate();
  await Promise.all(Array.from({length:14},(_,i)=>s.openScreenRead('other-'+i)));
  const block=Promise.withResolvers(),began=Promise.withResolvers();
  vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{began.resolve();await block.promise;return new Response(null,{status:503});});
  const read=screenFesGas({exports},env,null,'{}');await began.promise;
  expect(await s.openScreenRead('client-closed')).toBe(false);
  block.resolve();await expect(read).rejects.toThrow('fes_unavailable');
  expect(await s.openScreenRead('next')).toBeTruthy();
});
it('unreachable and unresponsive coordinator both allow the underlying screen lookup',async()=>{
  const origin=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({ok:true}));
  for(const open of [async()=>{throw Error('offline');},()=>new Promise(()=>{})]) {
    const ctx={exports:{GrandFesIntake:{getByName:()=>({openScreenRead:open})}}};
    expect(await screenFesGas(ctx,env,null,'{}')).toEqual({ok:true});
  }
  expect(origin).toHaveBeenCalledTimes(2);
});
