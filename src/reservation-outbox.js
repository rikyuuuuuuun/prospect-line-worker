import { DurableObject } from 'cloudflare:workers';

const DELIVERY_DELAY_MS = 5 * 60 * 1000;
// Longer than both the hourly monitor and the maximum retry interval.
const DELIVERY_INCIDENT_WINDOW_MS = 2 * 60 * 60 * 1000;
const CHAT_RECEIPT_GRACE_MS = 5 * 60 * 1000;
const CHAT_INCIDENT_WINDOW_MS = 24 * 60 * 60 * 1000;


// Public channel IDs from the venue registry. Credentials stay in Worker secrets.
const CONTACT_ROUTES = {
  "a/saitama-shibakawa": ["1656472703","@562piovu","LINE_SECRET_A_SAITAMA_SHIBAKAWA"],
  "a/sugishita": ["2011029322","@200enije","LINE_SECRET_A_SUGISHITA"],
  "a/mizuhodai": ["2011029530","@643dirsg","LINE_SECRET_A_MIZUHODAI"],
  "a/kamekubo": ["2011029563","@555byzyl","LINE_SECRET_A_KAMEKUBO"],
  "a/ageo-fujimi": ["2011029580","@618njbiv","LINE_SECRET_A_AGEO_FUJIMI"],
  "a/ageo-shibakawa": ["2011029598","@031psush","LINE_SECRET_A_AGEO_SHIBAKAWA"],
  "a/kasumigaseki-nishi": ["2011029617","@658bckfq","LINE_SECRET_A_KASUMIGASEKI_NISHI"],
  "b/tsuruse": ["2011408359","@701ybbjf","LINE_SECRET_B_TSURUSE"],
  "b/meiho": ["2011408572","@854rjhva","LINE_SECRET_B_MEIHO"],
  "b/omiya-higashi": ["2011408599","@153tbebb","LINE_SECRET_B_OMIYA_HIGASHI"],
  "b/tsurugashima-daiichi": ["2011408614","@844cbhoq","LINE_SECRET_B_TSURUGASHIMA_DAIICHI"],
  "b/okegawa-nishi": ["2011408593","@586ywolp","LINE_SECRET_B_OKEGAWA_NISHI"],
  "b/kitamoto-higashi": ["2011408610","@035qecth","LINE_SECRET_B_KITAMOTO_HIGASHI"],
  "b/kamihira-kita": ["2011408607","@315fqpri","LINE_SECRET_B_KAMIHIRA_KITA"],
  "c/katayanagi": ["2011409926","@121ubobv","LINE_SECRET_C_KATAYANAGI"],
  "c/muneoka-daini": ["2011409945","@052vkmbc","LINE_SECRET_C_MUNEOKA_DAINI"],
  "c/kamine": ["2011409951","@404uygmb","LINE_SECRET_C_KAMINE"],
  "c/kumagaya-nishi": ["2011409929","@682kagnw","LINE_SECRET_C_KUMAGAYA_NISHI"],
  "c/gyoda-nishi": ["2011409943","@560qelug","LINE_SECRET_C_GYODA_NISHI"],
  "c/asaka-dai10": ["2011409934","@464jkqfz","LINE_SECRET_C_ASAKA_DAI10"],
  "c/tokorozawa-minami": ["2011409939","@797qzyrp","LINE_SECRET_C_TOKOROZAWA_MINAMI"],
  "c/kurohama-minami": ["2011409949","@933svovx","LINE_SECRET_C_KUROHAMA_MINAMI"],
  "d/obukuro-higashi": ["2011097141","@726gczku","LINE_SECRET_D_OBUKURO_HIGASHI"],
  "d/shimooshi": ["2011097155","@247preab","LINE_SECRET_D_SHIMOOSHI"],
  "d/izumi": ["2011097160","@282brihg","LINE_SECRET_D_IZUMI"],
  "d/yagisaki": ["2011097169","@661mxgjz","LINE_SECRET_D_YAGISAKI"],
  "d/nakano": ["2011097172","@291iuvnc","LINE_SECRET_D_NAKANO"],
  "d/ebinuma": ["2011097173","@686xzxiw","LINE_SECRET_D_EBINUMA"],
  "d/komatsu": ["2011097179","@007fezwt","LINE_SECRET_D_KOMATSU"],
  "d/shima": ["2011097185","@001ismpb","LINE_SECRET_D_SHIMA"],
  "e/tsurugashima-fuji": ["2012230791","@565heezj","LINE_SECRET_E_TSURUGASHIMA_FUJI"],
  "e/tsurugashima-minami": ["2012899713","@732hgauo","LINE_SECRET_E_TSURUGASHIMA_MINAMI"],
  "e/asaka-dai9": ["2012899714","@246cblhf","LINE_SECRET_E_ASAKA_DAI9"]
};
const CONTACT_DELAY_MS=2*60*1000;
const STAMP_REQUEST='担当スタッフからご案内をお送りするため、お手数ですがこちらのトークにスタンプを1つお送りください😊';

function contactReceipt(venue,payload){
  const waiting=payload.receptionType==='waitlist';
  const title=waiting?'【体験キャンセル待ちを受け付けました】':'【体験予約を受け付けました】';
  const lines=[title,'','会場：'+venue.replace(/小学校体育館$/,'小体育館')];
  for(const child of payload.children){
    const grade=/^[1-6]年生$/.test(child.grade)?'小学'+child.grade:child.grade;
    lines.push('氏名：'+child.name.replace(/様$/,'')+'様','学年：'+grade);
  }
  const [,month,day]=payload.experienceDate.split('-');
  lines.push('体験日：'+(waiting?'未定（キャンセル待ち）':Number(month)+'月'+Number(day)+'日'),
    '希望クラス：'+payload.className,'','お申込みありがとうございます！','',STAMP_REQUEST);
  return lines.join('\n');
}

// One object per reservation. Never persist LINE ID tokens or forwarding secrets.
export class ReservationOutbox extends DurableObject {
  async accept(route, payload, venue) {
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
      const received=await txn.get('chatReceivedAt');
      if(!received){
        await txn.put('contactTarget',payload.lineUserId);
        // The server supplies the public venue name. Never use a client-supplied
        // destination or include referral, free-text notes or other family data.
        if(venue){
          await txn.put('contactReceipt',contactReceipt(venue,payload));
          await txn.put('contactDueAt',record.acceptedAt+CONTACT_DELAY_MS);
        }
        await txn.put('chatDueAt',record.acceptedAt+CHAT_RECEIPT_GRACE_MS);
      }
      // The signed LINE message normally starts GAS sync. A missing webhook
      // must not discard the backup or disable the existing five-minute monitor.
      const waitForChat=payload.requestId.startsWith('CF-')&&!received;
      await txn.setAlarm(Date.now()+(waitForChat?30000:1000));
      return { ok: true, receiptId: record.receiptId, duplicate: false, acceptedAt: record.acceptedAt };
    });
  }

  async alarm() {
    // Only a minimal message link is kept if the phone closed before form sync.
    const record = await this.ctx.storage.transaction(async txn=>{
      const current=await txn.get('record');
      if(!current && await txn.get('chatReceivedAt')){
        await txn.delete('chatLink');await txn.delete('chatReceivedAt');
      }
      return current;
    });
    const chatDueAt = await this.ctx.storage.get('chatDueAt');
    const contactDueAt=await this.ctx.storage.get('contactDueAt');
    if(record?.kind==='booking' && contactDueAt && Date.now()>=contactDueAt && chatDueAt && Date.now()<chatDueAt){
      // Preserve the five-minute incident monitor across an interrupted LINE call.
      await this.ctx.storage.setAlarm(Math.min(chatDueAt,Date.now()+60000));
      await this.sendContact(record,true);
    }
    if (record?.kind === 'booking' && chatDueAt && Date.now() >= chatDueAt) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      const contactTask=this.sendContact(record).catch(()=> 'storage_error');
      try {
        const diagnostic = this.ctx.exports.ReservationOutbox.getByName('diagnostic-v1', { locationHint: 'apac' });
        const [, mail] = await Promise.all([
          diagnostic.recordMissingChatReceipt(),
          this.forwardToGas(record.route, { source: 'reservation_missing_chat_alert',
            receiptId: record.receiptId, acceptedAt: record.acceptedAt, bookingRoute: record.route || '' }),
        ]);
        if (mail?.ok !== true || mail.receiptAlert !== 'sent') throw Error('mail_not_acknowledged');
        if(await contactTask==='storage_error')throw Error('contact_storage');
        await this.ctx.storage.delete('chatDueAt');
      } catch (_) {
        console.error(JSON.stringify({ event: 'reservation_chat_monitor_retry', receiptId: record.receiptId }));
      }
      const outcome=await contactTask;
      if(outcome==='storage_error')console.error(JSON.stringify({event:'trial_contact_storage_error',receiptId:record.receiptId}));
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
      const contact=await txn.get('contactDueAt');
      await txn.setAlarm(Math.min(nextAttempt,due?nextAlert:Infinity,contact||Infinity));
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
        else if (due) await txn.setAlarm(Math.min((await txn.get('contactDueAt'))||Infinity,due>Date.now()?due:Date.now()+60000));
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

  async sendContact(record,early=false) {
    const storage=this.ctx.storage;
    const previous=await storage.get('contactOutcome');
    if(previous)return previous;
    const target=await storage.get('contactTarget');
    if(!target||await storage.get('chatReceivedAt'))return 'skipped';
    const due=await storage.get('contactDueAt');
    if(due && Date.now()<due)return 'not_due';
    // Old synced bookings have already discarded their application details.
    const text=await storage.get('contactReceipt')||'お申込みありがとうございます！\n\n'+STAMP_REQUEST;
    const route=record.route;
    const run=async()=>{
      if(!Object.hasOwn(CONTACT_ROUTES,route)||!/^U[0-9a-f]{32}$/i.test(target))return 'invalid';
      if(Date.now()-record.acceptedAt>CHAT_INCIDENT_WINDOW_MS)return 'expired';
      const [channelId,basicId,secretBinding]=CONTACT_ROUTES[route];
      if(!this.env[secretBinding]&&!(route==='a/saitama-shibakawa'&&this.env.LINE_CHANNEL_SECRET))return 'no_credentials';
      const {credentials}=await import('./grand-fes-line.js');
      const token=await credentials({route,channelId},this.env,{[route]:{secretBinding}});
      if(!token)return 'auth_failed';
      const headers={Authorization:'Bearer '+token};
      const api='https://api.line.me/v2/bot/';
      const opts=()=>({redirect:'manual',signal:AbortSignal.timeout(8000)});
      const info=await fetch(api+'info',{...opts(),headers});
      if(!info.ok||(await info.json()).basicId!==basicId)return 'venue_mismatch';
      const key=await storage.transaction(async tx=>{
        if(await tx.get('chatReceivedAt')||await tx.get('contactOutcome'))return null;
        const id=await tx.get('contactKey')||crypto.randomUUID();
        await tx.put('contactKey',id);
        return id;
      });
      if(!key)return 'skipped';
      for(let i=0;i<2;i++){
        if(await storage.get('chatReceivedAt'))return 'skipped';
        try{
          const res=await fetch(api+'message/push',{...opts(),method:'POST',
            headers:{...headers,'Content-Type':'application/json','X-Line-Retry-Key':key},
            body:JSON.stringify({to:target,messages:[{type:'text',text}]})});
          await res.body?.cancel();
          if(res.ok||(res.status===409&&res.headers.has('x-line-accepted-request-id')))return 'accepted';
          if(res.status<500)return 'http_'+res.status;
        }catch(_){/* Ambiguous transport result: reuse the same LINE retry key. */}
      }
      return 'unknown';
    };
    const outcome=await run().catch(()=> 'unavailable');
    const saved=await storage.transaction(async tx=>{
      await tx.delete('contactDueAt');
      // Retry only a transient failure at the monitor deadline with the same LINE key.
      if(early && ['unknown','unavailable','auth_failed','http_429'].includes(outcome))return outcome;
      const result=await tx.get('contactOutcome')||outcome;
      await tx.put('contactOutcome',result);
      await tx.delete('contactTarget');
      await tx.delete('contactReceipt');
      return result;
    });
    const event={event:'trial_contact',receiptId:record.receiptId,outcome:saved};
    if(saved==='accepted'||saved==='skipped')console.log(JSON.stringify(event));
    else console.error(JSON.stringify(event));
    return saved;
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
      if(!record){
        // Scoped by signed webhook route + sender + request ID, never by a client flag.
        if(!/^FORM-CF-[a-f0-9-]{32,36}$/i.test(receiptId)||!link?.messageId||!link.userId||!link.route)return false;
        if(!await txn.get('chatReceivedAt')){
          await txn.put('chatReceivedAt',Date.now());
          await txn.put('chatLink',link);
          await txn.setAlarm(Date.now()+CHAT_INCIDENT_WINDOW_MS);
        }
        return true;
      }
      if(record.kind!=='booking'||record.receiptId!==receiptId)return false;
      if (await txn.get('chatReceivedAt')) return true;
      const receivedAt = Date.now();
      await txn.put('chatReceivedAt', receivedAt);
      await txn.delete('contactTarget');
      await txn.delete('contactReceipt');
      await txn.delete('contactDueAt');
      const due = await txn.get('chatDueAt');
      if (due && receivedAt < due) await txn.delete('chatDueAt');
      if (link?.messageId) {
        // The existing GAS receipt linker needs only these fields, never the children's details.
        await txn.put('chatLink', link);
        if(record.state==='synced'||(record.state==='pending'&&!record.attempts&&receiptId.startsWith('FORM-CF-')))
          await txn.setAlarm(Date.now()+1000);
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
      if (due) await txn.setAlarm(Math.min((await txn.get('contactDueAt'))||Infinity,due>Date.now()?due:Date.now()+60000));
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
