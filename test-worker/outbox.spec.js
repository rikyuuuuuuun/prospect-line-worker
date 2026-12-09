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
