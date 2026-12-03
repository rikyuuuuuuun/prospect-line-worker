import { env, exports } from 'cloudflare:workers';
import { createMessageBatch, createExecutionContext, getQueueResult, reset } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/worker.js';

const QUEUE = 'prospect-line-webhook-events';
const route = 'b/tsuruse';
const chat = { type: 'message', webhookEventId: '01SYNTHETIC', source: { userId: 'U' + '3'.repeat(32) },
  message: { type: 'text', text: 'synthetic chat' } };
let network;
beforeEach(() => { network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External traffic disabled')); });
afterEach(async () => { vi.restoreAllMocks(); await reset(); });

async function signedRequest(events, secret = env.LINE_SECRET_B_TSURUSE) {
  const body = JSON.stringify({ destination: 'synthetic', events });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return { body, request: new Request('https://fixture.invalid/line/' + route,
    { method: 'POST', body, headers: { 'x-line-signature': btoa(String.fromCharCode(...bytes)) } }) };
}
function message(id, body, attempts = 1) { return { id, timestamp: new Date(), attempts, body }; }
async function consume(messages, inspect) {
  const batch = createMessageBatch(QUEUE, messages);
  if (inspect) inspect(batch);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

it('acknowledges a verified webhook after enqueueing it, without waiting for GAS', async () => {
  const send = vi.spyOn(env.LINE_WEBHOOK_QUEUE, 'send').mockResolvedValue(undefined);
  const { body, request } = await signedRequest([chat]);
  const response = await exports.default.fetch(request);
  expect(response.status).toBe(200);
  expect(network).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ v: 1, route, body });
});

it('confirms forwarded LIFF entries through the durable batch after identity verification, without any venue webhook',async()=>{
  const owner='U'+'a'.repeat(32),code='6'.repeat(32);
  const send=vi.spyOn(env.LINE_WEBHOOK_QUEUE,'send').mockResolvedValue(undefined);
  const handoff=vi.spyOn(env.GRAND_FES_RECEIPTS,'sendBatch').mockResolvedValue(undefined);
  const confirm=fields=>worker.fetch(new Request('https://fixture.invalid/api/grand-fes/confirm',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({idToken:'fixture',code,expectVenueChat:false,...fields})}),env,createExecutionContext());
  network.mockResolvedValueOnce(Response.json({}, {status:400}));
  expect((await confirm({})).status).toBe(401);expect(send).not.toHaveBeenCalled();
  expect((await confirm({rehearsalInvite:'bad'})).status).toBe(403);expect(send).not.toHaveBeenCalled();
  network.mockResolvedValueOnce(Response.json({sub:owner,aud:env.LINE_LOGIN_CHANNEL_ID}));
  const response=await confirm({user:'wrong',route:'b/tsuruse',staffRehearsal:true,at:1});
  expect(await response.json()).toEqual({ok:true,queued:true});
  const item=send.mock.lastCall[0];
  expect(item).toMatchObject({v:2,user:owner,code,test:false,expectVenueChat:false});
  expect(item.at).toBeGreaterThan(1);expect(item).not.toHaveProperty('route');
  network.mockImplementation(async(_,init)=>{
    const {source,entries}=JSON.parse(init.body);
    expect(source).toBe('grand_fes_confirm_batch');expect(entries[0]).toMatchObject({user:owner,route:null,code});
    return Response.json({ok:true,receipts:[{id:'GF27-001',route}]});
  });
  expect((await consume([message('forwarded',item)])).explicitAcks).toEqual(['forwarded']);
  expect(handoff.mock.lastCall[0][0].body).toEqual({id:'GF27-001',route});
});

it('rejects an invalid signature before anything is enqueued', async () => {
  const send = vi.spyOn(env.LINE_WEBHOOK_QUEUE, 'send').mockResolvedValue(undefined);
  const { request } = await signedRequest([chat], 'wrong-secret');
  expect((await exports.default.fetch(request)).status).toBe(401);
  expect(send).not.toHaveBeenCalled();
});

it('routes a signed A-team keyword to the receipt queue and mirrors the original message; rejects bad signatures and preserves mixed envelopes',async()=>{
  const a='a/saitama-shibakawa',secret='example-secret-for-a-only';
  const receipts=vi.fn().mockResolvedValue(undefined),ordinary=vi.fn().mockResolvedValue(undefined),mirror=vi.fn().mockResolvedValue(undefined),jobs=[];
  const e={...chat,timestamp:Date.now(),source:{type:'user',userId:chat.source.userId},
    message:{id:'message-123',type:'text',text:'グランドフェス控え'},replyToken:'test-reply'};
  const bindings={...env,LINE_SECRET_A_SAITAMA_SHIBAKAWA:secret,LINE_WEBHOOK_MODE:'queue',ASSISTANT_ENABLED:'true',
    GRAND_FES_RECEIPTS:{send:receipts},LINE_WEBHOOK_QUEUE:{send:ordinary}};
  const ctx={exports:{AssistantInbox:{getByName:()=>({receive:mirror})}},waitUntil:p=>jobs.push(p)};
  const dispatch=async(events,key=secret)=>{
    const {request}=await signedRequest(events,key);
    return worker.fetch(new Request('https://fixture.invalid/line/'+a,request),bindings,ctx);
  };
  expect((await dispatch([e],'wrong')).status).toBe(401);
  expect(receipts).not.toHaveBeenCalled();expect(mirror).not.toHaveBeenCalled();
  expect((await dispatch([e])).status).toBe(200);await Promise.all(jobs);
  expect(receipts.mock.calls[0][0]).toMatchObject({kind:'keyword',route:a,user:chat.source.userId,test:false});
  expect(mirror).toHaveBeenCalledTimes(1);expect(mirror.mock.calls[0][0][0].body).toBe('グランドフェス控え');
  expect((await dispatch([e,chat])).status).toBe(200);
  expect(ordinary).toHaveBeenCalledTimes(1);expect(receipts).toHaveBeenCalledTimes(1);
  expect(network).not.toHaveBeenCalled();
});

it('falls back to the synchronous GAS forward when the enqueue fails', async () => {
  vi.spyOn(env.LINE_WEBHOOK_QUEUE, 'send').mockRejectedValue(new Error('queue unavailable'));
  network.mockImplementation(async () => Response.json({ ok: true }));
  const { body, request } = await signedRequest([chat]);
  expect((await exports.default.fetch(request)).status).toBe(200);
  expect(network).toHaveBeenCalledTimes(1);
  expect(network.mock.calls[0][1].body).toBe(body);
});

it('LINE_WEBHOOK_MODE=sync keeps the original path, including 502 for LINE redelivery', async () => {
  const send = vi.spyOn(env.LINE_WEBHOOK_QUEUE, 'send').mockResolvedValue(undefined);
  network.mockImplementation(async () => Response.json({ ok: false, message: 'unauthorized' }));
  const { request } = await signedRequest([chat]);
  const response = await worker.fetch(request, { ...env, LINE_WEBHOOK_MODE: 'sync' }, createExecutionContext());
  expect(response.status).toBe(502);
  expect(send).not.toHaveBeenCalled();
});

it('the consumer forwards to GAS once per attempt and acknowledges on success', async () => {
  network.mockImplementation(async () => Response.json({ ok: true, processed: 1 }));
  const { body } = await signedRequest([chat]);
  const result = await consume([message('ok', { v: 1, route, body, receivedAt: Date.now() })]);
  expect(result.explicitAcks).toEqual(['ok']);
  expect(result.retryMessages).toEqual([]);
  expect(network).toHaveBeenCalledTimes(1);
  const url = new URL(network.mock.calls[0][0]);
  expect(url.searchParams.get('route')).toBe(route);
  expect(network.mock.calls[0][1].body).toBe(body);
});

it('retries only the failed message with exponential backoff capped at five minutes', async () => {
  const { body } = await signedRequest([chat]);
  network.mockImplementationOnce(async () => new Response('busy', { status: 503 }))
    .mockImplementationOnce(async () => Response.json({ ok: true }))
    .mockImplementationOnce(async () => Response.json({ ok: false, message: 'lock timeout' }));
  const retries = [];
  const result = await consume([
    message('first', { v: 1, route, body }, 1),
    message('second', { v: 1, route, body }, 1),
    message('late', { v: 1, route, body }, 9),
  ], batch => batch.messages.forEach(item => {
    const retry = item.retry.bind(item);
    item.retry = options => { retries.push([item.id, options]); return retry(options); };
  }));
  expect(result.explicitAcks).toEqual(['second']);
  expect(result.retryMessages.map(item => item.msgId)).toEqual(['first', 'late']);
  expect(retries).toEqual([['first', { delaySeconds: 15 }], ['late', { delaySeconds: 300 }]]);
});

it('drops malformed queue messages instead of retrying them forever', async () => {
  const result = await consume([message('bad', { v: 99, route, body: '{}' }), message('route', { v: 1, route: 'x/unknown', body: '{}' })]);
  expect(result.explicitAcks).toEqual(['bad', 'route']);
  expect(network).not.toHaveBeenCalled();
});

it('hands ten signed venue confirmations to one ledger commit before any receipt push; lost handoff retries', async () => {
  const send = vi.spyOn(env.LINE_WEBHOOK_QUEUE, 'send').mockResolvedValue(undefined);
  const receipts = vi.spyOn(env.GRAND_FES_RECEIPTS, 'sendBatch').mockResolvedValue(undefined);
  const items=[];
  for (let i=1;i<=10;i++) {
    const event={...chat,timestamp:Date.now(),source:{type:'user',userId:'U'+i.toString(16).padStart(32,'0')},
      message:{type:'text',text:'【スタッフテスト】GRAND FES 2027 申込を送信します\n照合番号 '+i.toString(16).padStart(32,'0')}};
    const {request}=await signedRequest([event]);
    expect((await exports.default.fetch(request)).status).toBe(200);
    items.push(message('confirm-'+i, send.mock.lastCall[0]));
  }
  network.mockImplementation(async (_,req)=>{
    const {source,entries}=JSON.parse(req.body);
    expect(source).toBe('grand_fes_confirm_batch');expect(entries.length).toBe(10);
    expect(entries.every(e=>e.route===route && e.test===true)).toBe(true);
    return Response.json({ok:true,receipts:entries.map((_,i)=>({route,id:'TEST-GF27-'+String(i+1).padStart(3,'0')}))});
  });
  receipts.mockRejectedValueOnce(new Error('durable enqueue unavailable'));
  expect((await consume(items)).retryMessages.length).toBe(10);
  expect((await consume(items)).explicitAcks.length).toBe(10);
  expect(network).toHaveBeenCalledTimes(2);
  expect(receipts.mock.lastCall[0][0].body).toEqual({id:'TEST-GF27-001',route});
});

it('delivers committed receipts via their venue, retrying only unsuccessful pushes', async () => {
  const ids=['GF27-001','GF27-002','GF27-003'];
  const to='U'+'a'.repeat(32), retryKey=crypto.randomUUID(); let pushes=0;
  network.mockImplementation(async (url,req)=>{
    if (String(url).includes('/oauth2/v3/token')) return Response.json({access_token:'synthetic'});
    if (String(url).includes('/message/push')) return new Response('{}',{status:++pushes===1?200:503});
    const {source,entries}=JSON.parse(req.body);
    if (source==='grand_fes_receipts_read') return Response.json({ok:true,receipts:entries.map(({id})=>({
      id,route,channelId:'2011408359',sent:id===ids[2],to,retryKey,text:'【GRAND FES 2027　申込控え】\n'+id}))});
    expect(source).toBe('grand_fes_receipts_mark');expect(entries).toHaveLength(1);
    return Response.json({ok:true,receipts:entries});
  });
  const batch=createMessageBatch('prospect-grand-fes-receipts',ids.map(id=>message(id,{id,route})));
  const ctx=createExecutionContext();
  await worker.queue(batch,env,ctx);
  const result=await getQueueResult(batch,ctx);
  expect(pushes).toBe(2);expect(result.explicitAcks).toHaveLength(2);expect(result.explicitAcks).toContain(ids[2]);
  expect(result.retryMessages).toHaveLength(1);
});

it('persists a quota stop across consumer invocations, exposes it in health and preserves operator acknowledgement',async()=>{
  const id='GF27-081',to='U'+'2'.repeat(32),retryKey=crypto.randomUUID();
  let pushes=0,markReady=false;
  network.mockImplementation(async(url,req)=>{
    if(String(url).includes('/oauth2/')) return Response.json({access_token:'synthetic'});
    if(String(url).includes('/message/push')) {
      pushes++;return Response.json({message:'You have reached your monthly limit.'},{status:429});
    }
    const {source}=JSON.parse(req.body);
    if(source==='grand_fes_receipts_read') return Response.json({ok:true,receipts:[{id,to,route,channelId:'2011408359',
      retryKey,text:'【GRAND FES 2027　申込控え】\n'+id}]});
    expect(source).toBe('grand_fes_receipts_hold');
    return Response.json(markReady?{ok:true,receipts:[{id}]}:{ok:false,message:'fes_busy'});
  });
  const run=async()=>{
    const batch=createMessageBatch('prospect-grand-fes-receipts',[message(id,{id,route})]);
    await worker.queue(batch,env,{exports});return getQueueResult(batch,createExecutionContext());
  };
  const store=exports.GrandFesIntake.getByName('grand-fes-2027:live',{locationHint:'apac'});
  expect((await run()).retryMessages).toHaveLength(1);
  expect((await store.health()).monthly).toBe(1);
  await store.review('ack-quota',id);markReady=true;
  expect((await run()).explicitAcks).toEqual([id]);expect(pushes).toBe(1);
  expect((await store.health()).monthly).toBe(0);
});
