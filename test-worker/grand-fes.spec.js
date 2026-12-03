import { env } from 'cloudflare:workers';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/worker.js';
import { AvailabilitySnapshot } from '../src/availability-snapshot.js';
import {handleVenueLine} from '../src/grand-fes-line.js';

const origin = 'https://fixture.invalid';
const request = (path, body) => worker.fetch(new Request(origin+path, body ? {
  method:'POST', body:JSON.stringify(body)
} : undefined), env, {});
afterEach(() => vi.restoreAllMocks());

it('本番の互換日でもLINEへのリクエストを作れ、会場の接続状態を照合できる',async()=>{
  const route='b/tsuruse';
  vi.spyOn(globalThis,'fetch').mockImplementation(async (url,init)=>{
    const req=new Request(url,init);
    expect(req.redirect).toBe('manual');
    if(req.url.endsWith('/token'))return Response.json({access_token:'fixture'});
    return Response.json({active:true,endpoint:'https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+route});
  });
  expect(await handleVenueLine('status',{route,channelId:'1234567890'},{SECRET:'test'},{[route]:{secretBinding:'SECRET'}}))
    .toEqual({ok:true,state:'ready'});
});

it('アプリから会場別の内部送信・点検を直接実行できない',async()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected outbound call'));
  for(const action of ['send','status','requested']){
    expect((await request('/internal/grand-fes/'+action,{id:'GF27-001',route:'b/tsuruse'})).status).toBe(403);
  }
  expect(outbound).not.toHaveBeenCalled();
});

it('受付前にLINEログインも台帳アクセスも使わず現在時刻だけを返す', async () => {
  const upstream = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected upstream request'));
  const start = Date.now();
  const response = await request('/api/grand-fes/time');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const time = await response.json();
  expect(Object.keys(time)).toEqual(['now']);
  expect(time.now).toBeGreaterThanOrEqual(start);
  expect(time.now).toBeLessThanOrEqual(Date.now());
  expect(upstream).not.toHaveBeenCalled();
});

it.each(['/apply?activity=grand-fes-2027','/apply?liff.state=%2F%3Factivity%3Dgrand-fes-2027'])(
  '配布リンクとLIFF初回リダイレクトで大会画面を表示 %s', async path => {
    const response = await request(path);
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain('GRAND FES 2027');
    expect(page).not.toContain('id="school"');
    expect(page).toContain('id="parkingDialog"');
    expect(page).not.toContain('所属会場</span><select');
    expect(page).not.toContain('settings.routes');
    expect(page).not.toContain('__ACTIVITY_LIFF_ID__');
  });

it.each([false,true])(
  '実機テストの署名を配信前に検査し、直接・一次リダイレクトからSDKを待たずに表示する %s',async wrapped=>{
    const invite='a7'.repeat(24);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(invite));
    const hash=Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
    const query='activity=grand-fes-2027&rehearsal='+invite;
    const path=wrapped?'liff.state='+encodeURIComponent('/?'+query):query;
    const url=origin+'/apply?'+path;
    expect((await worker.fetch(new Request(url),{...env,GRAND_FES_REHEARSAL_INVITE_HASH:''},{})).status).toBe(403);
    const response=await worker.fetch(new Request(url),{...env,GRAND_FES_REHEARSAL_INVITE_HASH:hash},{}),html=await response.text();
    expect(response.headers.get('cache-control')).toContain('no-cache');
    expect(html).not.toContain('<script defer src="https://static.line-scdn.net/liff');
    expect(html).toContain('"test":true');
    expect(html).not.toContain('__ACTIVITY_LIFF_ID__');
  });

it('他の募集の既存画面を維持する', async () => {
  expect(await (await request('/apply?activity=other')).text()).not.toContain('<title>GRAND FES');
});

it('台帳の照会・送信でトークンの本人だけを転送する', async () => {
  const owner = 'U' + 'a'.repeat(32);
  const calls = [];
  vi.spyOn(globalThis,'fetch').mockImplementation(async (url,opts) => {
    if(String(url).includes('oauth2')) return Response.json({sub:owner,aud:env.LINE_LOGIN_CHANNEL_ID});
    const payload = JSON.parse(opts.body);
    calls.push(payload);
    return Response.json(payload.source === 'grand_fes_form' ? {ok:true,window:{state:'open'}} :
      {ok:true,receipt:{id:'GF27-FIXTURE'},delivery:'accepted'});
  });
  for (const action of ['form','submit','receipt']) {
    const response = await request('/api/grand-fes/'+action,{idToken:'fixture',lineUserId:'wrong',venueLink:'bdbbe49665b70c98',route:'untrusted',order:{total:0,phone:'09000000000'}});
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  expect(calls[1].order.phone).toBe('09000000000');
  expect(calls.map(c=>c.venueLink)).toEqual([undefined,'bdbbe49665b70c98',undefined]);
  expect(calls[1].route).not.toBe('untrusted');
  expect(calls.map(c=>c.lineUserId)).toEqual([owner,owner,owner]);
  expect(calls.map(c=>c.source)).toEqual(['grand_fes_form','grand_fes_submit','grand_fes_receipt']);
});

it('大会の台数は同時300件を1回にまとめ、期限切れ後は再照会する',async()=>{
  const records=new Map(),instance={env,ctx:{storage:{get:async k=>records.get(k),put:async(k,v)=>records.set(k,v)}}};
  const read=recent=>AvailabilitySnapshot.prototype.getRehearsalParking.call(instance,recent);
  let release;const gate=new Promise(r=>{release=r;});
  const origin=vi.spyOn(globalThis,'fetch').mockImplementation(async(_,opts)=>{
    expect(JSON.parse(opts.body)).toEqual({source:'grand_fes_rehearsal_parking'});
    await gate;
    return Response.json({ok:true,checkedAt:Date.now(),parkingAvailability:{state:'full',remaining:0,capacity:180},history:['private']});
  });
  const batch=Promise.all(Array.from({length:300},()=>read(false)));release();
  const result=await batch;expect(origin).toHaveBeenCalledTimes(1);
  expect(result[0]).not.toHaveProperty('history');
  await read(false);expect(origin).toHaveBeenCalledTimes(1);
  instance.rehearsalParking={...result[0],checkedAt:Date.now()-2*60*60*1000};
  await read(true);expect(origin).toHaveBeenCalledTimes(1);
  await read(false);expect(origin).toHaveBeenCalledTimes(2);
  instance.rehearsalParking={...result[0],checkedAt:Date.now()-25*60*60*1000};
  await read(true);expect(origin).toHaveBeenCalledTimes(3);
});

it('失敗した直後の300件は再集計せず、時刻付きの前回値または未取得を返す',async()=>{
  let now=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>now);
  const records=new Map(),instance={env,ctx:{storage:{get:async k=>records.get(k),put:async(k,v)=>records.set(k,v)}}};
  const run=()=>AvailabilitySnapshot.prototype.getRehearsalParking.call(instance,false,false);
  const origin=vi.spyOn(globalThis,'fetch').mockImplementation(async(_,opts)=>{
    expect(JSON.parse(opts.body).source).toBe('grand_fes_parking');throw new Error('offline');
  });
  expect(await run()).toBe(null);
  await Promise.all(Array.from({length:300},run));expect(origin).toHaveBeenCalledTimes(1);
  now+=5010;
  instance.rehearsalParking={checkedAt:now-60000,parkingAvailability:{state:'full',remaining:0,capacity:180}};
  expect((await run()).stale).toBe(true);
  await Promise.all(Array.from({length:300},run));expect(origin).toHaveBeenCalledTimes(2);
});

it('本人確認失敗時は台帳へ転送せず、旧GASの応答を受付成功にしない',async()=>{
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(new Response('{}',{status:400}));
  expect((await request('/api/grand-fes/form',{idToken:'invalid'})).status).toBe(401);
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockResolvedValueOnce(Response.json({sub:'U'+'a'.repeat(32),aud:env.LINE_LOGIN_CHANNEL_ID}))
    .mockResolvedValueOnce(Response.json({ok:true,processed:0}));
  expect((await request('/api/grand-fes/submit',{idToken:'fixture'})).status).toBe(503);
});

it('テスト招待とLINE本人を確認してから専用台帳を選び、招待値は台帳へ送らない',async()=>{
  const invite='a7'.repeat(24);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(invite))),n=>n.toString(16).padStart(2,'0')).join('');
  const posts=[];
  const upstream=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,opts)=>{
    if(String(url).includes('oauth2')) return Response.json({sub:'U'+'a'.repeat(32),aud:env.LINE_LOGIN_CHANNEL_ID});
    posts.push(JSON.parse(opts.body)); return Response.json({ok:true,window:{state:'open'}});
  });
  const call=body=>worker.fetch(new Request(origin+'/api/grand-fes/form',{method:'POST',body:JSON.stringify({idToken:'fixture',...body})}),
    {...env,GRAND_FES_REHEARSAL_INVITE_HASH:hash},{});
  for (const value of ['', 'b'.repeat(48), null]) expect((await call({rehearsalInvite:value})).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  expect((await call({rehearsalInvite:invite})).status).toBe(200);
  expect(posts[0].staffRehearsal).toBe(true);expect(posts[0]).not.toHaveProperty('rehearsalInvite');
  expect((await call({staffRehearsal:true})).status).toBe(200);
  expect(posts[1]).not.toHaveProperty('staffRehearsal');
});

it('仮入力は照合番号だけを返し、申込経由チームの指定を受け付けない',async()=>{
  const code='0123456789abcdef0123456789abcdef';
  vi.spyOn(globalThis,'fetch').mockImplementation(async (url,opts)=>{
    if(String(url).includes('oauth2')) return Response.json({sub:'U'+'a'.repeat(32),aud:env.LINE_LOGIN_CHANNEL_ID});
    const {order,venueOnly}=JSON.parse(opts.body);
    expect(venueOnly).toBe(true);
    expect(order).not.toHaveProperty('team');
    expect(order).not.toHaveProperty('route');
    return Response.json({ok:true,confirmationCode:code,team:'A',venue:'運営限定'});
  });
  const res=await request('/api/grand-fes/submit',{idToken:'fixture',venueOnly:true,order:{team:'B',route:'b/tsuruse'}});
  expect(await res.json()).toEqual({ok:true,confirmationCode:code});
});

it('確定済みのLINE申込を照会しても、現在の画面には控えの明細を返さない',async()=>{
  vi.spyOn(globalThis,'fetch').mockImplementation(async url=>{
    if(String(url).includes('oauth2')) return Response.json({sub:'U'+'a'.repeat(32),aud:env.LINE_LOGIN_CHANNEL_ID});
    return Response.json({ok:true,delivery:'pending',receipt:{id:'GF27-001',children:[{name:'見本'}],parking:'確保'}});
  });
  const response=await request('/api/grand-fes/receipt',{idToken:'fixture',statusOnly:true});
  expect(await response.json()).toEqual({ok:true,delivery:'pending',receipt:{id:'GF27-001'}});
});
