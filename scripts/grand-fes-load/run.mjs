// Run one scenario. See README.md for a complete matrix and fixture placement.
import { readFileSync, writeFileSync } from 'node:fs';
import { gas as gasDir } from './paths.mjs';
import { fixture, fixtureKey, hex, randomSource, sleep, user } from './runtime.mjs';
import { report } from './score.mjs';
import { localDevice } from './browser.mjs';

const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.split('=')));
const settings = {
  households: Number(args.n || 300), latency: Number(args.gas || 4000), fixedLatency: args.fixed==='1', maxCalls: Number(args.limit || 30),
  seed:Number(args.seed ?? 12345),reopen:Number(args.reopen || 0),again:Number(args.again || 0),officialPercent:Number(args.off ?? 70),
  receiptFormat:args.receipt || 'current',
  mode: args.mode || 'wave', outage: Number(args.outage || 0), linkOutage: Number(args.linkOutage || 0),
  profile: args.profile || 'release', page: args.page || 'fixed', forms: 6,
};
if (!Number.isInteger(settings.households) || settings.households < 2 || settings.households > 400 ||
    !['cliff','wave'].includes(settings.mode) || !['fixed','baseline'].includes(settings.page) ||
    !['release','compat','baseline','ledger'].includes(settings.profile) || !Number.isSafeInteger(settings.seed) ||
    ![settings.reopen,settings.again,settings.officialPercent].every(n=>Number.isInteger(n)&&n>=0&&n<=100) ||
    !Number.isInteger(settings.maxCalls) || settings.maxCalls<1 || settings.maxCalls>30 ||
    !['current','v61'].includes(settings.receiptFormat) ||
    settings.receiptFormat==='v61' && !['compat','baseline'].includes(settings.profile)) throw Error('Invalid scenario');
const { households, mode } = settings;
const app = await fixture(settings);
const active = new Set(), errors = [];
function background(job) {
  const task = job.catch(e => errors.push(e.message)).finally(() => active.delete(task));
  active.add(task);
}
const waitUntil = async (predicate, until, interval = 500) => {
  while (!predicate() && Date.now() < until) await sleep(Math.min(interval, Math.max(1, until - Date.now())));
  return Boolean(predicate());
};
const official = n => (n * 37) % 100 < settings.officialPercent;
const random = randomSource(settings.seed);
const venueFile = new URL('apps/line-intake-gateway/src/GrandFesVenueLinks.gs', gasDir);
const venues = [...readFileSync(venueFile, 'utf8').matchAll(/'([a-f0-9]{16})':'([a-e][/][a-z0-9-]+)'/g)].map(m => m.slice(1));
if (!venues.length) throw Error('No venue links in GAS fixture');
const headers = { authorization: 'Bearer ' + fixtureKey };
const prepared = await app.call('/internal/grand-fes/prepare', { test: false }, headers);
if (prepared.status !== 200) throw Error('Cannot initialize fixture');
const grades = ['年少','年中','年長','小学1年生','小学4年生','小学6年生','中学2年生','その他'];
function family(n) {
  const count = 1 + (n % 7 === 0 ? 3 : n % 3 === 0 ? 1 : 0);
  const children = Array.from({ length: count }, (_, i) => {
    const grade = grades[(n + i) % grades.length];
    return { name: '架空' + n + '番' + i, kana: 'カクウ', grade,
      ...(grade === 'その他' ? { gradeDetail: '2歳' } : {}), gender: ['男','女','その他'][(n+i)%3],
      ticket: ['arena','festival','none'][(n+i)%3] };
  });
  return { school: '', phone: '090' + String(10000000 + n), parking: true, extra: { arena: n%4, festival: n%3 }, children };
}

async function lookup(record, manual = false) {
  const { base, code } = record;
  const state = await app.client('state', { ...base, code });
  if (state.state !== 'confirmed') return false;
  if (settings.page === 'fixed') {
    // The page shows the number and stays where it is. Details arrive only in LINE.
    if (!manual) { record.autoId = state.id; record.autoIdAt = Date.now(); }
    record.visible = { id: state.id };
    return true;
  }
  const result = await app.client('receipt', { ...base, code, includeHistory: true, separateParking: true });
  if (!result.receipt?.id) throw Error('Missing receipt details');
  if (!manual) {
    record.autoId = result.receipt.id;
    record.autoIdAt = Date.now();
  }
  record.visible = result.receipt;
  return true;
}

async function recover(record) {
  const id = record.visible.id, route = record.venue[1];
  let word;
  try { word = (await app.client('venue-chat', { ...record.base, receiptId: id })).keyword; }
  catch { word = 'グランドフェス控え ' + id; } // Text the real page displays on button failure.
  record.keyword = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    await sleep(3000 + random() * 5000);
    const event = await app.webhook(route, record.uid, word, 'keyword');
    record.keyword.push(event);
    if (await waitUntil(() => event.replyAt, event.at + 60000)) return;
  }
}

let releaseGate;
const gate = new Promise(resolve => { releaseGate = resolve; });
let atGate = 0;
async function household(record) {
  const { n, uid, order, venue } = record;
  if (mode === 'wave' && n > households * .6) await sleep(random() * 60000);
  const session = await app.client('session', { idToken: 'tok-' + n });
  const base = { user: uid, identityProof: session.identityProof };
  record.base = base;
  if (settings.page === 'baseline') await app.client('state', base);
  background(app.client('parking', { allowRecent: true }).then(s => {
    if (s.refreshNeeded) return app.client('parking', { allowRecent: false });
  }));
  if (mode === 'wave') await sleep(20000 + random() * 50000);
  const device=record.device=localDevice();
  record.messages=[];record.discards=0;
  const open=()=>app.page.openTab({
    uid,venueLink:venue[0],device,
    request:async(action,data)=>{
      const result=await app.client(action,{...data,...base});
      if(action==='prepare-order' && data.discard) record.discards++;
      return result;
    },
    onPost:list=>{
      record.messages.push(...list.map(m=>m.text));
      // A family chat produces no official account webhook.
      if(record.official && list.length) background((async()=>{
        await sleep(250+random()*700);
        record.event=await app.webhook(venue[1],uid,list[0].text,'automatic');
      })());
    },
    onOrder:async data=>{
      // A slow HTTP request can reach the Worker after its associated LINE signal.
      if(record.reopened) await sleep(1100);
      record.orderDispatchedAt=Date.now();record.code=data.code;record.payload={...base,...data};
      return app.client('order',{...base,...data});
    },
  });
  record.reopened=(n*53)%100<settings.reopen;
  if(record.reopened) {
    record.previousCode=await open().review(order);
    await sleep(3000);
  }
  const tab=open(),preparedCode=await tab.review(order);
  record.staged=Boolean(preparedCode);
  if (mode === 'cliff') {
    atGate++;
    if (atGate === households) releaseGate();
    await gate;
  }
  record.clicked = Date.now();
  const outcome=await tab.submit();
  const {code,payload}=record;
  record.accepted = Date.now();
  record.at = outcome.at;
  if (n % 11 === 0) background(app.client('order', payload).then(result => {
    if (result.code !== code) throw Error('Retry returned a different code');
  }));
  let i = 0;
  while (Date.now() - record.accepted < 600000) {
    if (i >= app.page.grace.length && settings.page === 'baseline') break;
    const delay = app.page.grace[i++] ?? 30000;
    if (Date.now() + delay > record.accepted + 600000) break;
    await sleep(delay);
    try { if (await lookup(record)) break; } catch { /* the actual page schedules another attempt */ }
  }
  for (let i = 0; !record.visible && i < 6; i++) {
    await sleep(10000 + random() * 30000);
    try { await lookup(record, true); } catch { /* a household tries the manual status button again */ }
  }
  if (!record.visible) return;
  if (record.official) await waitUntil(() => record.event?.replyAt, record.clicked + 70000);
  if (!record.event?.replyAt) await recover(record);
  if ((n*29)%100<settings.again) await applyAgain(record);
}

// The same family opens the same link and fills a blank form. Odd families repeat the
// registered children; even families send them together with a new child.
async function applyAgain(record) {
  const { n, uid, venue, base } = record;
  const added={ ...record.order.children[0], name:'架空'+n+'番追加' };
  const order={ ...record.order, extra:{ arena:0, festival:0 }, children:n%2 ? record.order.children : [record.order.children[0],added] };
  const again=record.again={ uid, venue, order };
  const tab=app.page.openTab({
    uid,venueLink:venue[0],device:record.device,
    request:(action,data)=>app.client(action,{...data,...base}),
    onPost:list=>{
      if(record.official && list.length) background((async()=>{
        await sleep(250+random()*700);
        again.event=await app.webhook(venue[1],uid,list[0].text,'again');
      })());
    },
    onOrder:data=>{again.code=data.code;return app.client('order',{...base,...data});},
  });
  await tab.review(order);
  again.clicked=Date.now();
  await tab.submit();
  for(let i=0;i<30 && !again.id;i++) {
    const state=await app.client('state',{...base,code:again.code});
    if(state.state==='confirmed') again.id=state.id;
    else await sleep(2000);
  }
  if(record.official) await waitUntil(()=>again.event?.replyAt,again.clicked+70000);
}

const people = Array.from({ length: households }, (_, i) => {
  const n = i+1;
  return { n, uid: user(n), code: hex('order-' + n), order: family(n), venue: venues[n % venues.length], official: official(n) };
});
const forms = Array.from({ length: settings.forms }, (_, i) => ({
  uid: 'FORM-' + hex('form-' + i).slice(0,24),
  order: { school: '', phone: '080' + String(11112220+i), parking: true, extra: { arena: 0, festival: 0 },
    children: [{ name: 'フォーム' + i, kana: 'フォーム', school: '', grade: '年少', gender: '女', ticket: 'none' }] },
}));
const started = Date.now();
app.start();
const stall = setTimeout(releaseGate, 30000);
const sync = setInterval(() => {try {app.gas.ctx.syncGrandFesStaffLedger();} catch (e) {errors.push(e.message);}}, 60000);
try {
  console.error('Running isolated scenario', JSON.stringify(settings));
  const jobs=Promise.all([
    ...people.map(p => household(p).catch(e => { p.error = e.message; })),
    ...forms.map(async (form, i) => {
      if (mode === 'cliff') { await gate; await sleep(i*200); } else await sleep(15000+i*9000);
      form.clicked = Date.now();
      const result = await app.call('/internal/grand-fes/form-order', {user:form.uid,order:form.order,at:form.clicked}, headers);
      if (result.status !== 200 || !result.value.ok) app.stats.formFailures++;
    }),
  ]);
  if(settings.profile==='ledger') {
    // Keep all normal browser/reply jobs running through the last write. The fixed-latency
    // scenario measures the ledger only; a 15s read times out on the 15s page deadline.
    jobs.catch(error=>errors.push(error.message));
    await waitUntil(()=>people.every(p=>p.accepted) && app.ledger().length===households+forms.length,started+600000);
  } else {
    await jobs;
    await Promise.all([...active]);
  }
  let health;
  for (let attempt=0;attempt<180;attempt++) {
    health=await app.health();
    if (!health.live.pending && !health.live.delivery && !(health.live.markBacklog || health.live.marksPending)) break;
    await sleep(1000);
  }
  app.gas.ctx.syncGrandFesStaffLedger();
  const output = report({settings,people,forms,app,health,started,errors});
  const json=JSON.stringify(output,null,2)+'\n';
  if (args.output) writeFileSync(args.output,json,'utf8');
  else process.stdout.write(json);
  console.error('Scenario complete', output.passed ? 'PASS' : 'FAIL', JSON.stringify(output.failed));
  if (!output.passed) process.exitCode=1;
} finally {
  clearInterval(sync); clearTimeout(stall);
  await app.dispose();
}
if(settings.profile==='ledger') process.exit(process.exitCode || 0);
