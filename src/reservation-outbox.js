import { DurableObject } from 'cloudflare:workers';

const DELIVERY_DELAY_MS = 5 * 60 * 1000;
// Longer than both the hourly monitor and the maximum retry interval.
const DELIVERY_INCIDENT_WINDOW_MS = 2 * 60 * 60 * 1000;
const CHAT_RECEIPT_GRACE_MS = 5 * 60 * 1000;
const CHAT_INCIDENT_WINDOW_MS = 24 * 60 * 60 * 1000;

// One object per reservation. Never persist LINE ID tokens or forwarding secrets.
export class ReservationOutbox extends DurableObject {
  async accept(route, payload) {
    if (!this.env.GAS_WEBHOOK_URL || !this.env.GAS_FORWARD_KEY) throw new Error('gas_not_configured');
    if (payload?.source !== 'reservation_form' || !/^[A-Za-z0-9-]{16,80}$/.test(payload.requestId || '') || !/^U[0-9a-f]{32}$/i.test(payload.lineUserId || '')) throw new Error('invalid_request');
    // A LINE display-name change does not turn an unchanged retry into a new booking.
    const { lineDisplayName: _displayName, ...dedupePayload } = payload;
    const canonical = JSON.stringify({ route, payload: dedupePayload });
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))), b => b.toString(16).padStart(2, '0')).join('');
    return this.ctx.storage.transaction(async txn => {
      const existing = await txn.get('record');
      if (existing) {
        if (existing.hash !== hash) throw new Error('reservation_request_conflict');
        return { ok: true, receiptId: existing.receiptId, duplicate: true, acceptedAt: existing.acceptedAt };
      }
      const record = { kind: 'booking', state: 'pending', hash, route, payload, attempts: 0,
        receiptId: 'FORM-' + payload.requestId, acceptedAt: Date.now() };
      // Storage transaction includes the alarm. A response never acknowledges a
      // booking whose durable retry schedule failed to commit.
      await txn.put('record', record);
      await txn.put('chatDueAt', record.acceptedAt + CHAT_RECEIPT_GRACE_MS);
      await txn.setAlarm(Date.now() + 1000);
      return { ok: true, receiptId: record.receiptId, duplicate: false, acceptedAt: record.acceptedAt };
    });
  }

  async alarm() {
    const record = await this.ctx.storage.get('record');
    const chatDueAt = await this.ctx.storage.get('chatDueAt');
    if (record?.kind === 'booking' && chatDueAt && Date.now() >= chatDueAt) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      try {
        const diagnostic = this.ctx.exports.ReservationOutbox.getByName('diagnostic-v1', { locationHint: 'apac' });
        const [, mail] = await Promise.all([
          diagnostic.recordMissingChatReceipt(),
          this.forwardToGas(record.route, { source: 'reservation_missing_chat_alert',
            receiptId: record.receiptId, acceptedAt: record.acceptedAt, bookingRoute: record.route || '' }),
        ]);
        if (mail?.ok !== true || mail.receiptAlert !== 'sent') throw Error('mail_not_acknowledged');
        await this.ctx.storage.delete('chatDueAt');
      } catch (_) {
        console.error(JSON.stringify({ event: 'reservation_chat_monitor_retry', receiptId: record.receiptId }));
      }
    }
    if (!record || record.state === 'synced') {
      if (record) await this.finishChatDelivery(record);
      return;
    }
    if (record.kind === 'probe') {
      await this.ctx.storage.put('record', { ...record, state: 'synced', completedAt: Date.now() });
      return;
    }
    const attempts = (record.attempts || 0) + 1;
    const delay = Math.min(3600000, 5000 * 2 ** Math.min(attempts - 1, 10));
    // Arm the next durable attempt before external I/O. A crash, deployment, or
    // lost GAS response keeps the same request ID and cannot lose the booking.
    await this.ctx.storage.transaction(async txn => {
      await txn.put('record', { ...record, attempts, lastAttemptAt: Date.now() });
      const nextAttempt = Date.now() + Math.max(30000, delay);
      const due = await txn.get('chatDueAt');
      const nextAlert = due > Date.now() ? due : Date.now() + 60000;
      await txn.setAlarm(due ? Math.min(nextAlert, nextAttempt) : nextAttempt);
    });
    try {
      const result = await this.forwardToGas(record.route, record.payload);
      if (!result || result.ok !== true) throw new Error('gas_not_acknowledged');
      await this.ctx.storage.transaction(async txn => {
        // Remove the temporary personal-data copy after explicit GAS success.
        // Keep a small receipt/hash tombstone for replay protection.
        await txn.put('record', { kind: 'booking', state: 'synced', hash: record.hash,
          receiptId: record.receiptId, route: record.route, acceptedAt: record.acceptedAt, completedAt: Date.now(), attempts });
        const due = await txn.get('chatDueAt');
        if (await txn.get('chatLink')) await txn.setAlarm(Date.now() + 1000);
        else if (due) await txn.setAlarm(due > Date.now() ? due : Date.now() + 60000);
        else await txn.deleteAlarm();
      });
      console.log(JSON.stringify({ event: 'reservation_synced', receiptId: record.receiptId, route: record.route, attempts }));
    } catch (_) {
      // Details from GAS may contain private information. Log only the reference.
      console.error(JSON.stringify({ event: 'reservation_sync_retry', receiptId: record.receiptId,
        objectId: this.ctx.id.toString(), route: record.route, attempts }));
      if (Date.now() - record.acceptedAt >= DELIVERY_DELAY_MS) {
        try {
          const diagnostic = this.ctx.exports.ReservationOutbox.getByName('diagnostic-v1', { locationHint: 'apac' });
          await diagnostic.recordDeliveryIncident();
        } catch (_) {
          console.error(JSON.stringify({ event: 'reservation_delivery_monitor_write_failed' }));
        }
      }
      // The already-committed next alarm survives even if this handler terminates.
    }
  }

  async forwardToGas(route, payload) {
    const url = new URL(this.env.GAS_WEBHOOK_URL);
    url.searchParams.set('key', this.env.GAS_FORWARD_KEY);
    // Pre-upgrade synced bookings have no route. GAS can resolve their venue from the receipt.
    if (route) url.searchParams.set('route', route);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), redirect: 'follow', signal: controller.signal });
      if (!response.ok) { await response.body?.cancel(); throw new Error('gas_http_error'); }
      return await response.json();
    } finally { clearTimeout(timer); }
  }

  // Called only through the Worker's fixed diagnostic object, never a booking.
  async startProbe() {
    return this.ctx.storage.transaction(async txn => {
      const old = await txn.get('record');
      if (old?.kind === 'booking') throw new Error('invalid_probe');
      if (old && Date.now() - old.acceptedAt < 60000) return this.publicProbe(old);
      const record = { kind: 'probe', state: 'pending', acceptedAt: Date.now() };
      await txn.put('record', record);
      await txn.setAlarm(Date.now() + 1000);
      return this.publicProbe(record);
    });
  }

  async probeStatus() { return this.publicProbe(await this.ctx.storage.get('record')); }
  publicProbe(record) {
    if (record && record.kind !== 'probe') throw new Error('invalid_probe');
    return { ok: true, state: record?.state || 'empty', acceptedAt: record?.acceptedAt || null, completedAt: record?.completedAt || null };
  }

  // Only the time is shared with the monitor. This key is independent of the storage probe.
  async recordDeliveryIncident() {
    await this.ctx.storage.put('lastDeliveryIncidentAt', Date.now());
  }

  async deliveryHealth() {
    const lastIncidentAt = await this.ctx.storage.get('lastDeliveryIncidentAt');
    const delayed = lastIncidentAt !== undefined && Date.now() - lastIncidentAt < DELIVERY_INCIDENT_WINDOW_MS;
    const lastMissing = await this.ctx.storage.get('lastMissingChatAt');
    if (lastMissing && Date.now() - lastMissing < CHAT_INCIDENT_WINDOW_MS) {
      return { ok: false, state: 'recent_missing_chat_receipt' };
    }
    return { ok: !delayed, state: delayed ? 'recent_delivery_failure' : 'no_recent_delivery_failure' };
  }

  async recordMissingChatReceipt() {
    await this.ctx.storage.put('lastMissingChatAt', Date.now());
  }

  async confirmChatReceipt(receiptId, link) {
    return this.ctx.storage.transaction(async txn => {
      const record = await txn.get('record');
      if (record?.kind !== 'booking' || record.receiptId !== receiptId) return false;
      if (await txn.get('chatReceivedAt')) return true;
      const receivedAt = Date.now();
      await txn.put('chatReceivedAt', receivedAt);
      const due = await txn.get('chatDueAt');
      if (due && receivedAt < due) await txn.delete('chatDueAt');
      if (link?.messageId) {
        // The existing GAS receipt linker needs only these fields, never the children's details.
        await txn.put('chatLink', link);
        if (record.state === 'synced') await txn.setAlarm(Date.now() + 1000);
      }
      return true;
    });
  }

  async finishChatDelivery(record) {
    const link = await this.ctx.storage.get('chatLink');
    if (link) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      const event = { type: 'message', timestamp: link.timestamp, source: { type: 'user', userId: link.userId },
        message: { type: 'text', id: link.messageId, text: link.title + '\n受付番号：' + record.receiptId } };
      try {
        const result = await this.forwardToGas(link.route, { events: [event] });
        if (result?.ok !== true || result.chatReceipts !== 1) throw Error('chat_receipt_not_linked');
        await this.ctx.storage.delete('chatLink');
      } catch (_) {
        console.warn(JSON.stringify({ event: 'reservation_chat_link_retry', receiptId: record.receiptId }));
        return;
      }
    }
    await this.ctx.storage.transaction(async txn => {
      const due = await txn.get('chatDueAt');
      if (due) await txn.setAlarm(due > Date.now() ? due : Date.now() + 60000);
      else if (!await txn.get('chatLink')) await txn.deleteAlarm();
    });
  }

  async chatReceiptStatus() {
    const records = await this.ctx.storage.get(['record', 'chatReceivedAt']);
    return { known: records.get('record')?.kind === 'booking', received: Boolean(records.get('chatReceivedAt')) };
  }

  // No public route exposes this. Operators can inspect a receipt using a
  // server-authorized tool without logging the children's personal information.
  async status() {
    const record = await this.ctx.storage.get('record');
    return record ? { state: record.state, receiptId: record.receiptId, acceptedAt: record.acceptedAt,
      completedAt: record.completedAt || null, attempts: record.attempts || 0 } : null;
  }
}
