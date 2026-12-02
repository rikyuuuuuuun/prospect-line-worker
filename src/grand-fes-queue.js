import { handleVenueLine } from './grand-fes-line.js';

export const GRAND_FES_RECEIPT_QUEUE = 'prospect-grand-fes-receipts';
const confirmation = /^(【スタッフテスト】)?GRAND FES 2027 申込を送信します\n照合番号 ([a-f0-9]{32})$/;

// Only verified, single-confirmation envelopes take the batch path.
// Mixed envelopes still pass through the original dispatcher in order.
export function grandFesConfirmation(item, routes) {
  if (item?.v === 2 && item.kind === 'grand_fes_confirm' && /^U[\da-f]{32}$/i.test(item.user) &&
      /^[a-f0-9]{32}$/.test(item.code) && Number.isSafeInteger(item.at) && item.at > 0 &&
      typeof item.test === 'boolean' && typeof item.expectVenueChat === 'boolean') {
    return {route:null,user:item.user,code:item.code,at:item.at,test:item.test,expectVenueChat:item.expectVenueChat};
  }
  if (item?.v !== 1 || !Object.hasOwn(routes, item.route) || typeof item.body !== 'string') return null;
  let events;
  try { events = JSON.parse(item.body).events; } catch { return null; }
  if (!Array.isArray(events) || events.length !== 1) return null;
  const [event] = events;
  if (event?.type !== 'message' || event.message?.type !== 'text' || event.source?.type !== 'user' ||
      !/^U[\da-f]{32}$/i.test(event.source.userId) || !Number.isSafeInteger(event.timestamp) || event.timestamp <= 0) return null;
  const match = confirmation.exec(event.message.text);
  return match ? {route:item.route, user:event.source.userId, at:event.timestamp, code:match[2], test:Boolean(match[1])} : null;
}

async function batchCall(env, forward, source, entries) {
  // The GAS gateway needs an active transport route, even for a venue-independent
  // confirmation. Only the per-entry signed route is used for venue attribution.
  const result = await forward(env, entries[0].route || 'a/saitama-shibakawa', JSON.stringify({source,entries}), 1);
  if (!result?.ok || !Array.isArray(result.receipts)) throw new Error('fes_batch_unconfirmed');
  return result.receipts;
}

function retry(message) {
  message.retry({delaySeconds:Math.min(300, 2 ** Math.min(message.attempts, 9))});
}

export async function commitGrandFesBatch(confirmed, env, forward) {
  try {
    const receipts = await batchCall(env, forward, 'grand_fes_confirm_batch', confirmed.map(c => c.entry));
    if (receipts.length) await env.GRAND_FES_RECEIPTS.sendBatch(receipts.map(({id,route}) => ({
      body:{id,route}, contentType:'json',
    })));
    confirmed.forEach(({message}) => message.ack());
  } catch {
    confirmed.forEach(({message}) => retry(message));
  }
}

export async function deliverGrandFesBatch(messages, env, routes, forward) {
  const items = messages.filter(m => /^(?:TEST-)?GF27-\d{3}$/.test(m.body?.id) && Object.hasOwn(routes, m.body.route));
  if (!items.length) return;
  const complete = new Set();
  try {
    const entries = items.map(({body}) => body);
    const receipts = await batchCall(env, forward, 'grand_fes_receipts_read', entries);
    const mark = [];
    // Queue storage contains only an ID and venue. Fetch the recipient and content
    // from the committed ledger, and reuse its LINE retry key after any interruption.
    const unique = new Map(receipts.map(r => [r.id, r]));
    await Promise.allSettled([...unique.values()].map(async receipt => {
      if (receipt.sent) { complete.add(receipt.id); return; }
      if (!entries.some(e => e.id === receipt.id && e.route === receipt.route)) return;
      const result = await handleVenueLine('send', receipt, env, routes, async () => ({...receipt,ok:true}));
      if (result.ok) mark.push({id:receipt.id,route:receipt.route,retryKey:receipt.retryKey});
    }));
    if (mark.length) {
      const marked = await batchCall(env, forward, 'grand_fes_receipts_mark', mark);
      marked.forEach(r => complete.add(r.id));
    }
  } catch {
    console.warn(JSON.stringify({event:'grand_fes_receipt_batch_retry',count:items.length}));
  } finally {
    for (const message of items) {
      if (complete.has(message.body.id)) message.ack();
      else retry(message);
    }
  }
}
