// Local workerd instance. All outbound traffic, including API hosts, terminates here.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { worker, bundle, modulesRoot } from './paths.mjs';
import { makeGas, gasHash } from './gas.mjs';
import { pageContract } from './browser.mjs';

const require = createRequire(new URL('package.json', worker));
const { Miniflare, Response, convertV4MiniflareOptions } = require('miniflare');
const { Pool } = require('undici');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const user = n => 'U' + n.toString(16).padStart(32, '0');
export const hex = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
export const fixtureKey = 'load-test-forward-key-uses-no-real-account';
export function randomSource(seed = 12345) {
  return () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 2 ** 32; };
}

function sheetLock() {
  let held = false;
  const waiters = [];
  return {
    acquire() {
      if (!held) { held = true; return Promise.resolve(true); }
      return new Promise(resolve => {
        const entry = { resolve };
        waiters.push(entry);
        entry.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(entry), 1);
          resolve(false);
        }, 10000);
      });
    },
    release() {
      const next = waiters.shift();
      if (next) { clearTimeout(next.timer); next.resolve(true); }
      else held = false;
    },
  };
}

export async function fixture({ latency, fixedLatency, maxCalls, outage, linkOutage, page: pageVersion }) {
  const random = randomSource(300);
  const opens = new Date(Date.now()-86400000).toISOString(), closes = new Date(Date.now()+86400000).toISOString();
  const gas = makeGas({ opens, closes });
  const source = readFileSync(new URL('worker.js', bundle), 'utf8');
  const opening = 'FES_OPENS = Date.parse("2026-12-20T12:00:00+09:00")';
  const closing = 'FES_CLOSES = Date.parse("2027-01-11T00:00:00+09:00")';
  if (!source.includes(opening) || !source.includes(closing)) throw Error('Fixture dates no longer match the Worker.');
  const script = source.replace(opening, `FES_OPENS = Date.parse("${opens}")`).replace(closing, `FES_CLOSES = Date.parse("${closes}")`);
  const htmlName = readdirSync(bundle).find(f => f.endsWith('.html'));
  const html = readFileSync(new URL(htmlName, bundle), 'utf8');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const versions = { workerSha256: digest(source), htmlSha256: digest(html), gasSha256: gasHash };
  if (pageVersion==='fixed') {
    const map=/\bvenueLinks\s*=\s*Object\.freeze\((\{[^}]+\})\)/.exec(source);
    if (!map) throw Error('Missing compiled venue link registry in Worker');
    const compiled=JSON.parse(map[1].replace(/,\s*}/,'}'));
    const registry=Object.entries(gas.venueLinks);
    if (!registry.length || Object.keys(compiled).length!==registry.length ||
        registry.some(([code,route])=>compiled[code]!==route)) throw Error('Worker and GAS venue link registries differ');
    versions.venueLinksChecked=registry.length;
  }
  const page = pageContract(html);
  const secrets = Object.fromEntries([...new Set(source.match(/LINE_SECRET_[A-Z0-9_]+/g))].map(k => [k, 'secret']));
  const lock = sheetLock();
  const stats = { gasCalls: {}, exceeded: 0, peak: 0, lockFailures: 0, formFailures: 0, blocked: 0,
    paid: 0, duplicateReplies: 0, invalidVenueAttempts: 0, memberFailures: 0, apiErrors: {}, transportRetries: {}, receivedBatches: [] };
  let inflight = 0, clockStart = Infinity;
  const written = new Map(), events = new Map(), entries = new Map();
  const original = gas.main.getSheetByName.bind(gas.main);
  gas.main.getSheetByName = name => {
    if (name === '17_LINE会員連携' && Date.now() >= clockStart && Date.now() < clockStart + linkOutage) {
      stats.memberFailures++;
      throw Error('Injected temporary spreadsheet error');
    }
    return original(name);
  };
  const ledger = () => original('GRAND FES 2027 申込')?.g.slice(1).filter(r => r[0]) ?? [];
  async function gasCall(body, route) {
    const action = body.source || 'webhook';
    stats.gasCalls[action] = (stats.gasCalls[action] || 0) + 1;
    if (Date.now() >= clockStart && Date.now() < clockStart + outage) {
      await sleep(300);
      return new Response('unavailable', { status: 503 });
    }
    if (inflight >= maxCalls) { stats.exceeded++; await sleep(300); return new Response('busy', { status: 429 }); }
    inflight++;
    stats.peak = Math.max(stats.peak, inflight);
    const d = fixedLatency ? latency : latency * (.75 + random() * .5);
    try {
      let result;
      if (['grand_fes_confirm_batch','grand_fes_receipts_mark','grand_fes_receipts_hold'].includes(action)) {
        await sleep(d * .25);
        if (!await lock.acquire()) {
          stats.lockFailures++;
          return Response.json({ ok: false, message: 'fes_busy' });
        }
        try {
          await sleep(d * .55);
          result = gas.post(body, route);
          if (action === 'grand_fes_confirm_batch') {
            for (const item of body.entries) if (!entries.has(item.user)) entries.set(item.user, { arrivedAt: item.arrivedAt, acceptedAt: item.acceptedAt });
            stats.receivedBatches.push({ size: body.entries.length, ok: result.ok, message: result.message });
            for (const row of ledger()) if (!written.has(row[2])) written.set(row[2], Date.now());
          }
        } finally { lock.release(); }
        await sleep(d * .20);
      } else {
        await sleep(fixedLatency ? d : d * .60);
        result = gas.post(body, route);
      }
      return Response.json(JSON.parse(JSON.stringify(result)));
    } catch {
      return Response.json({ ok: false, message: 'server_error' });
    } finally { inflight--; }
  }
  async function outbound(request) {
    const url = new URL(request.url);
    if (url.hostname === 'gas.invalid') return gasCall(await request.json(), url.searchParams.get('route'));
    if (url.hostname === 'api.line.me') {
      if (url.pathname === '/oauth2/v2.1/verify') {
        await sleep(80 + random() * 250);
        const params = new URLSearchParams(await request.text());
        return Response.json({ aud: params.get('client_id'), sub: user(+params.get('id_token').slice(4)) });
      }
      if (url.pathname === '/oauth2/v3/token') {
        await sleep(150);
        const params = new URLSearchParams(await request.text());
        return Response.json({ access_token: 'fixture-' + params.get('client_id') });
      }
      if (url.pathname === '/v2/bot/info') { await sleep(120); return Response.json({ basicId: '@fixture' }); }
      if (url.pathname === '/v2/bot/message/reply') {
        await sleep(150 + random() * 250);
        const body = await request.json(), token = events.get(body.replyToken);
        if (token?.replyAt) stats.duplicateReplies++;
        if (!token || token.replyAt || Date.now() - token.at >= 60000) return new Response('{}', { status: 400 });
        if (request.headers.get('authorization') !== 'Bearer fixture-' + gas.channels[token.route]) {
          stats.invalidVenueAttempts++;
          return new Response('{}', { status: 401 });
        }
        token.replyAt = Date.now();
        token.text = body.messages.map(m => m.text).join('\n');
        return Response.json({});
      }
      if (url.pathname === '/v2/bot/message/push') { stats.paid++; return Response.json({}); }
    }
    stats.blocked++;
    return new Response('Unrecognised fixture endpoint', { status: 599 });
  }
  const instance = new Miniflare(convertV4MiniflareOptions({
    modulesRoot, modules: [
      { type: 'ESModule', path: join(modulesRoot, 'worker.js'), contents: script },
      { type: 'Text', path: join(modulesRoot, htmlName), contents: html },
    ], compatibilityDate: '2026-08-12',
    bindings: {
      GAS_WEBHOOK_URL: 'https://gas.invalid/exec', GAS_FORWARD_KEY: fixtureKey,
      LINE_LOGIN_CHANNEL_ID: '1234567890', GRAND_FES_INTAKE: 'durable',
      LINE_WEBHOOK_MODE: 'queue', TRIAL_CONFIG_BRIDGE_ONLY: 'false', ...secrets, LINE_CHANNEL_SECRET: 'secret',
    },
    durableObjects: {},
    additionalUnboundDurableObjects: ['GrandFesIntake','ReservationOutbox','AvailabilitySnapshot','AssistantInbox'].map(className => ({ className, useSQLite: true })),
    queueProducers: { LINE_WEBHOOK_QUEUE: 'prospect-line-webhook-events', GRAND_FES_RECEIPTS: 'prospect-grand-fes-receipts' },
    queueConsumers: Object.fromEntries(['prospect-line-webhook-events','prospect-grand-fes-receipts'].map(q =>
      [q, {maxBatchSize: 10, maxBatchTimeout: 1, maxRetries: 100}])),
    outboundService: outbound, handleStructuredLogs() {},
  }));
  const endpoint=await instance.ready;
  if (!['127.0.0.1','[::1]','localhost'].includes(endpoint.hostname)) throw Error('Expected a local workerd listener');
  // Miniflare.dispatchFetch sets reset=true: every browser poll consumes a fresh TCP port.
  // Ordinary keep-alive HTTP to the same workerd listener keeps Windows TIME_WAIT sockets
  // from outnumbering the available ephemeral ports. All 300 orders and 210 signals can overlap.
  const pool=new Pool(endpoint.origin,{connections:640,keepAliveTimeout:60000,keepAliveMaxTimeout:60000});
  const origin = 'https://fixture.test';
  // On Windows an entire wave can briefly exhaust the emulator's loopback accept backlog.
  // Replay the identical request and event ID on socket failure; the LINE clock continues.
  async function dispatch(url, options) {
    for (let attempt=0; ; attempt++) {
      try {
        const path=new URL(url).pathname;
        const result=await pool.request({path,method:options?.method||'GET',signal:options?.signal,
          headers:{...options?.headers,'MF-Original-URL':url,'MF-Disable-Pretty-Error':'true'},body:options?.body});
        const bytes=await result.body.arrayBuffer();
        return new Response(bytes.byteLength ? bytes : null,{status:result.statusCode,headers:result.headers});
      }
      catch (error) {
        const kind=error.cause?.code || error.code;
        if (!['ECONNREFUSED','ECONNRESET','UND_ERR_SOCKET','EADDRINUSE','ETIMEDOUT'].includes(kind) || attempt>=5) throw error;
        stats.transportRetries[kind]=(stats.transportRetries[kind]||0)+1;
        await sleep(200 * (attempt+1));
      }
    }
  }
  async function call(path, body, headers = {}, signal) {
    const response = await dispatch(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
    });
    return { status: response.status, value: await response.json() };
  }
  async function client(path, body) {
    const draft=path==='prepare-order';
    for (let attempt = 0; ; attempt++) {
      let res;
      const controller=new AbortController(), limit=draft ? 6000 : 15000;
      let timer;
      try {
        const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('client_timeout'));},limit);});
        res=await Promise.race([call('/api/grand-fes/'+path,{clientVersion:2,...body},{},controller.signal),timeout]);
      } catch { res={status:503,value:{message:controller.signal.aborted?'client_timeout':'local_transport'}}; }
      finally {clearTimeout(timer);}
      if (res.status === 200 && res.value.ok) return res.value;
      const key = path + ':' + res.status + ':' + (res.value.message || 'error');
      stats.apiErrors[key] = (stats.apiErrors[key] || 0) + 1;
      if (![429,502,503,504].includes(res.status) || draft || attempt === 3) throw Error(key);
      await sleep(1000 * 2 ** attempt + random() * 500);
    }
  }
  async function webhook(route, uid, message, kind) {
    const n = events.size + 1, replyToken = 'fixture-token-' + n;
    const token = { at: Date.now(), uid, route, kind };
    events.set(replyToken, token);
    const body = JSON.stringify({destination:'fixture',events:[{type:'message',timestamp:token.at,webhookEventId:'e'+n,
      replyToken,source:{type:'user',userId:uid},message:{id:'m'+n,type:'text',text:message}}]});
    const response = await dispatch(origin + '/line/' + route, { method: 'POST', body,
      headers: { 'x-line-signature': createHmac('sha256','secret').update(body).digest('base64') } });
    await response.arrayBuffer();
    if (response.status !== 200) throw Error('Signed webhook failed: ' + response.status);
    return token;
  }
  return { gas, stats, ledger, written, entries, events, page, versions, client, call, webhook,
    health: async () => (await dispatch(origin + '/health/grand-fes')).json(),
    start: () => { clockStart = Date.now(); }, dispose: async () => {await pool.destroy();await instance.dispose();} };
}
