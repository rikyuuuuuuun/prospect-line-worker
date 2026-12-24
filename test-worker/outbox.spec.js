import { exports } from 'cloudflare:workers';
import { runInDurableObject, runDurableObjectAlarm, evictDurableObject, reset } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const payload = () => ({ source: 'reservation_form', requestId: crypto.randomUUID(),
  lineUserId: 'U' + '1'.repeat(32), lineDisplayName: 'test', experienceDate: '2026-10-01',
  className: 'test', receptionType: 'reservation', children: [{ name: 'synthetic' }], referrer: '', notes: '' });
const stub = () => exports.ReservationOutbox.getByName(crypto.randomUUID());
let network;
beforeEach(() => { network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external traffic in tests')); });
afterEach(async () => { vi.restoreAllMocks(); await reset(); });

it('acknowledges only after the reservation and retry alarm survive eviction; no GAS call', async () => {
  const object = stub(); const data = payload();
  const receipt = await object.accept('test-route', data);
  expect(receipt.ok).toBe(true);
  expect(network).not.toHaveBeenCalled();
  await evictDurableObject(object);
  await runInDurableObject(object, async (_, state) => {
    expect((await state.storage.get('record')).payload).toEqual(data);
    expect(await state.storage.getAlarm()).toBeGreaterThan(0);
  });
});

it('deduplicates simultaneous submissions and rejects changed content under the same ID', async () => {
  const object = stub(); const data = payload();
  const results = await Promise.all([object.accept('test-route', data), object.accept('test-route', data)]);
  expect(results[0].receiptId).toBe(results[1].receiptId);
  expect(results.filter(x => x.duplicate)).toHaveLength(1);
  expect((await object.accept('test-route', { ...data, lineDisplayName: 'renamed' })).duplicate).toBe(true);
  await expect(Promise.resolve(object.accept('test-route', { ...data, notes: 'changed' }))).rejects.toThrow('reservation_request_conflict');
});

it('retries the exact same payload after a lost acknowledgement; clears personal data only on explicit success', async () => {
  const object = stub(); const data = payload();
  await object.accept('test-route', data);
  await runDurableObjectAlarm(object);
  expect((await object.status()).state).toBe('pending');
  await runInDurableObject(object, async (_, state) => {
    expect((await state.storage.get('record')).payload).toEqual(data);
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
  });
  network.mockImplementationOnce(async () => Response.json({ ok: true, duplicate: true }));
  await evictDurableObject(object);
  await runDurableObjectAlarm(object);
  expect(JSON.parse(network.mock.calls[1][1].body)).toEqual(data);
  expect((await object.status()).state).toBe('synced');
  await runInDurableObject(object, async (_, state) => {
    expect((await state.storage.get('record')).payload).toBeUndefined();
    expect(await state.storage.getAlarm()).toEqual(await state.storage.get('chatDueAt'));
  });
  expect((await object.accept('test-route', data)).duplicate).toBe(true);
});

it.each([{}, { ok: false }, { ok: 'true' }])('retains the booking when GAS does not explicitly acknowledge: %j', async result => {
  const object = stub(); await object.accept('test-route', payload());
  network.mockImplementationOnce(async () => Response.json(result));
  await runDurableObjectAlarm(object);
  expect((await object.status()).state).toBe('pending');
});

it('alerts the hourly monitor after an overdue GAS rejection and keeps the incident visible after recovery', async () => {
  const object = stub();
  const data = payload();
  await object.accept('test-route', data);
  const endpoint = 'https://fixture.invalid/health/reservation-delivery';
  network.mockImplementationOnce(async () => Response.json({ ok: false }));
  await runDurableObjectAlarm(object);
  expect((await exports.default.fetch(endpoint)).status).toBe(200);

  await runInDurableObject(object, async (_, state) => {
    const record = await state.storage.get('record');
    await state.storage.put('record', { ...record, acceptedAt: Date.now() - 6 * 60 * 1000 });
  });
  network.mockImplementationOnce(async () => Response.json({ ok: false }));
  await runDurableObjectAlarm(object);
  expect((await object.status()).state).toBe('pending');
  const response = await exports.default.fetch(endpoint);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ok: false, state: 'recent_delivery_failure' });

  network.mockImplementationOnce(async () => Response.json({ ok: true }));
  await runDurableObjectAlarm(object);
  expect((await object.status()).state).toBe('synced');
  expect((await exports.default.fetch(endpoint)).status).toBe(503);

  const diagnostic = exports.ReservationOutbox.getByName('diagnostic-v1', { locationHint: 'apac' });
  await runInDurableObject(diagnostic, async (_, state) => {
    expect(await state.storage.get('record')).toBeUndefined();
    await state.storage.put('lastDeliveryIncidentAt', Date.now() - 2 * 60 * 60 * 1000);
  });
  expect((await exports.default.fetch(endpoint)).status).toBe(200);
});

it('rolls back the booking if the retry alarm cannot be committed', async () => {
  const object = stub();
  await runInDurableObject(object, async (instance, state) => {
    const original = state.storage.transaction.bind(state.storage);
    const transaction = vi.spyOn(state.storage, 'transaction').mockImplementation(fn => original(txn => {
      txn.setAlarm = async () => { throw new Error('storage unavailable'); };
      return fn(txn);
    }));
    await expect(instance.accept('test-route', payload())).rejects.toThrow('storage unavailable');
    transaction.mockRestore();
    expect(await state.storage.get('record')).toBeUndefined();
  });
});

it('runs a durable synthetic probe without forwarding or creating a booking', async () => {
  const object = stub();
  expect((await object.startProbe()).state).toBe('pending');
  await evictDurableObject(object);
  await runDurableObjectAlarm(object);
  expect((await object.probeStatus()).state).toBe('synced');
  expect(network).not.toHaveBeenCalled();
});

it('monitors a lost phone after GAS success, and links a late manual receipt without resubmitting the booking', async () => {
  const data=payload(), object=stub();
  const receipt=await object.accept('a/kamekubo',data);
  network.mockImplementationOnce(async()=>Response.json({ok:true}));
  await runDurableObjectAlarm(object);
  expect((await object.status()).state).toBe('synced');
  await evictDurableObject(object);
  await runInDurableObject(object,async(_,state)=>state.storage.put('chatDueAt',Date.now()-1000));
  network.mockImplementationOnce(async()=>Response.json({ok:true,receiptAlert:'sent'}));
  await runDurableObjectAlarm(object);
  const health=await exports.default.fetch('https://fixture.invalid/health/reservation-delivery');
  expect(await health.json()).toEqual({ok:false,state:'recent_missing_chat_receipt'});
  expect(await object.chatReceiptStatus()).toEqual({known:true,received:false});
  const link={route:'a/kamekubo',userId:data.lineUserId,messageId:'12345',timestamp:Date.now(),title:'【体験予約を送信しました】'};
  expect(await object.confirmChatReceipt(receipt.receiptId,link)).toBe(true);
  expect(await object.confirmChatReceipt(receipt.receiptId,link)).toBe(true);
  expect(await object.chatReceiptStatus()).toEqual({known:true,received:true});
  network.mockImplementationOnce(async()=>Response.json({ok:false})).mockImplementationOnce(async()=>Response.json({ok:true,chatReceipts:1}));
  await runDurableObjectAlarm(object);
  await runDurableObjectAlarm(object);
  const contents=network.mock.calls.map(call=>JSON.parse(call[1].body));
  expect(contents.filter(v=>v.source==='reservation_form')).toHaveLength(1);
  expect(contents[1]).toEqual({source:'reservation_missing_chat_alert',receiptId:receipt.receiptId,
    acceptedAt:receipt.acceptedAt,bookingRoute:'a/kamekubo'});
  expect(contents[2].events[0].message).toEqual({type:'text',id:'12345',text:link.title+'\n受付番号：'+receipt.receiptId});
  expect(contents[3]).toEqual(contents[2]);
  await runInDurableObject(object,async(_,state)=>{
    expect(await state.storage.get('chatLink')).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it('retries an unacknowledged email even if a late receipt arrives before the next alarm', async () => {
  const object = stub();
  const receipt = await object.accept('a/kamekubo', payload());
  network.mockImplementationOnce(async () => Response.json({ok:true}));
  await runDurableObjectAlarm(object);
  await runInDurableObject(object, async (_, state) => {
    const record = await state.storage.get('record');
    delete record.route; // pre-upgrade tombstone
    await state.storage.put('record', record);
    await state.storage.put('chatDueAt', Date.now() - 500);
  });
  await object.confirmChatReceipt(receipt.receiptId);
  network.mockImplementationOnce(async () => Response.json({ok:true,processed:0})); // old GAS
  await runDurableObjectAlarm(object);
  await evictDurableObject(object);
  network.mockImplementationOnce(async () => Response.json({ok:true,receiptAlert:'sent'}));
  await runDurableObjectAlarm(object);
  const alerts = network.mock.calls.slice(1).map(([url, options]) => {
    expect(new URL(url).searchParams.has('route')).toBe(false);
    return JSON.parse(options.body);
  });
  expect(alerts).toHaveLength(2);
  expect(alerts[0]).toEqual(alerts[1]);
  expect(alerts[0].bookingRoute).toBe('');
  await runInDurableObject(object, async (_, state) => expect(await state.storage.getAlarm()).toBeNull());
});

it('sends no missing receipt email for an on-time chat receipt', async () => {
  const object = stub();
  const receipt = await object.accept('a/kamekubo', payload());
  await object.confirmChatReceipt(receipt.receiptId);
  network.mockImplementationOnce(async () => Response.json({ok:true}));
  await runDurableObjectAlarm(object);
  expect(network).toHaveBeenCalledTimes(1);
  await runInDurableObject(object, async (_, state) => expect(await state.storage.getAlarm()).toBeNull());
});

it('an approved missing-chat nudge checks the account and retries with one key, never faking a signed receipt',async()=>{
  const object=stub(),data=payload();
  const r=await object.accept('b/tsuruse',data);
  network.mockResolvedValueOnce(Response.json({ok:true}));
  await runDurableObjectAlarm(object);
  await runInDurableObject(object,async(_,state)=>{
    const record=await state.storage.get('record');
    await state.storage.put('record',{...record,acceptedAt:Date.now()-360000});
    await state.storage.put('chatDueAt',Date.now()-100);
  });
  const posts=[];
  network.mockImplementation(async(url,opts)=>{
    if(String(url).endsWith('/token'))return Response.json({access_token:'fixture'});
    if(String(url).endsWith('/info'))return Response.json({basicId:'@701ybbjf'});
    if(String(url).endsWith('/push')){
      posts.push(opts);
      if(posts.length===1)throw Error('response lost');
      return new Response(null,{status:409,headers:{'x-line-accepted-request-id':'fixture'}});
    }
    return Response.json({ok:true,receiptAlert:'sent'});
  });
  await runDurableObjectAlarm(object);
  await runInDurableObject(object,async(instance,state)=>{
    expect(await instance.sendContact(await state.storage.get('record'))).toBe('accepted');
  });
  expect(posts).toHaveLength(2);
  expect(posts[0].headers['X-Line-Retry-Key']).toBe(posts[1].headers['X-Line-Retry-Key']);
  expect(JSON.parse(posts[0].body).to).toBe(data.lineUserId);
  expect(posts[0].body).not.toContain('synthetic');
  expect(await object.chatReceiptStatus()).toEqual({known:true,received:false});
  await runInDurableObject(object,async(_,state)=>expect(await state.storage.get('contactTarget')).toBeUndefined());
});

it('no push for the wrong official account or after a signed receipt',async()=>{
  for(const received of [false,true]){
    const object=stub(),data=payload();
    const r=await object.accept('b/tsuruse',data);
    if(received)await object.confirmChatReceipt(r.receiptId);
    network.mockClear();
    network.mockImplementation(async url=>String(url).endsWith('/token')?
      Response.json({access_token:'fixture'}):Response.json({basicId:'@wrong'}));
    await runInDurableObject(object,async(instance,state)=>{
      expect(await instance.sendContact(await state.storage.get('record'))).toBe(received?'skipped':'venue_mismatch');
    });
    expect(network.mock.calls.some(([url])=>String(url).endsWith('/push'))).toBe(false);
  }
});

it.each([true,false])('chat-first joins a signed receipt and a booking exactly once, webhook first %s',async first=>{
  const data={...payload(),requestId:'CF-'+crypto.randomUUID()},object=stub(),route='b/tsuruse';
  const id='FORM-'+data.requestId;
  const link={route,userId:data.lineUserId,messageId:'12345',timestamp:Date.now(),title:'【体験予約を送信しました】'};
  if(first){
    expect(await object.confirmChatReceipt(id,link)).toBe(true);
    expect(await object.chatReceiptStatus()).toEqual({known:false,received:true});
    await evictDurableObject(object);
  }
  const booking=await object.accept(route,data);
  expect(booking.receiptId).toBe(id);
  if(!first)await runInDurableObject(object,async(_,state)=>{
    expect(await state.storage.getAlarm()).toBeGreaterThan(booking.acceptedAt+20000);
  });
  expect(await object.confirmChatReceipt(id,link)).toBe(true);
  expect((await object.accept(route,data)).duplicate).toBe(true);
  expect(await object.chatReceiptStatus()).toEqual({known:true,received:true});
  expect(network).not.toHaveBeenCalled();
  await runInDurableObject(object,async(_,state)=>{
    expect(await state.storage.get('contactTarget')).toBeUndefined();
    expect(await state.storage.get('chatDueAt')).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now()+1100);
  });
  network.mockImplementationOnce(async()=>Response.json({ok:true})).mockImplementationOnce(async()=>Response.json({ok:true,chatReceipts:1}));
  await runDurableObjectAlarm(object);
  await runDurableObjectAlarm(object);
  const calls=network.mock.calls.map(([,opts])=>JSON.parse(opts.body));
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(data);
  expect(calls[1].events[0].message.id).toBe(link.messageId);
  expect((await object.status()).state).toBe('synced');
});

it('an orphan chat link expires without creating a booking or sending a push',async()=>{
  const object=stub(),data=payload();
  const link={route:'b/tsuruse',userId:data.lineUserId,messageId:'123',timestamp:Date.now(),title:'【体験予約を送信しました】'};
  expect(await object.confirmChatReceipt('FORM-'+data.requestId,link)).toBe(false);
  expect(await object.confirmChatReceipt('FORM-CF-'+data.requestId,link)).toBe(true);
  await runDurableObjectAlarm(object);
  expect(await object.chatReceiptStatus()).toEqual({known:false,received:false});
  expect(network).not.toHaveBeenCalled();
});

it.each([false,true])('only a missing receipt at two minutes sends a stamp request, received %s',async received=>{
  const object=stub(),data={...payload(),requestId:'CF-'+crypto.randomUUID(),className:'前半',
    children:[{name:'例示 太郎',grade:'1年生'}],notes:'private notes',referrer:'third party'};
  const booking=await object.accept('b/tsuruse',data,'鶴瀬小学校体育館');
  const posts=[];
  network.mockImplementation(async(url,options)=>{
    if(String(url).endsWith('/token'))return Response.json({access_token:'fixture'});
    if(String(url).endsWith('/info'))return Response.json({basicId:'@701ybbjf'});
    if(String(url).endsWith('/push'))posts.push(JSON.parse(options.body));
    return Response.json({ok:true,receiptAlert:'sent',chatReceipts:1});
  });
  await runDurableObjectAlarm(object);
  await evictDurableObject(object);
  await runInDurableObject(object,async(instance,state)=>{
    expect(await state.storage.getAlarm()).toBe(booking.acceptedAt+120000);
    expect(await instance.sendContact(await state.storage.get('record'))).toBe('not_due');
  });
  expect(posts).toHaveLength(0);
  if(received)await object.confirmChatReceipt(booking.receiptId,{userId:data.lineUserId,route:'b/tsuruse',
    timestamp:Date.now(),title:'【体験予約を送信しました】',messageId:'6789'});
  else await runInDurableObject(object,async(_,state)=>state.storage.put('contactDueAt',Date.now()-1));
  await runDurableObjectAlarm(object);
  expect(posts).toHaveLength(received?0:1);
  if(!received){
    expect(posts[0]).toEqual({to:data.lineUserId,messages:[{type:'text',text:
      '【体験予約を受け付けました】\n\n会場：鶴瀬小体育館\n氏名：例示 太郎様\n学年：小学1年生\n体験日：10月1日\n希望クラス：前半\n\nお申込みありがとうございます！\n\n担当スタッフからご案内をお送りするため、お手数ですがこちらのトークにスタンプを1つお送りください😊'}]});
    await runInDurableObject(object,async(_,state)=>{
      expect(await state.storage.getAlarm()).toBe(booking.acceptedAt+300000);
      await state.storage.put('chatDueAt',Date.now()-1);
    });
    await runDurableObjectAlarm(object);
    expect(posts).toHaveLength(1);
  }
  await runInDurableObject(object,async(_,state)=>{
    for(const key of ['contactTarget','contactReceipt','contactDueAt'])expect(await state.storage.get(key)).toBeUndefined();
  });
});

it('waitlist family receipt keeps grades separate and makes no date promise',async()=>{
  const object=stub(),data={...payload(),receptionType:'waitlist',experienceDate:'',
    children:[{name:'太郎',grade:'年長'},{name:'花子',grade:'中学1年生'}]};
  await object.accept('b/tsuruse',data,'鶴瀬小学校体育館');
  await runInDurableObject(object,async(_,state)=>{
    const text=await state.storage.get('contactReceipt');
    expect(text).toContain('【体験キャンセル待ちを受け付けました】');
    expect(text).toContain('氏名：太郎様\n学年：年長\n氏名：花子様\n学年：中学1年生');
    expect(text).toContain('体験日：未定（キャンセル待ち）');
  });
});
