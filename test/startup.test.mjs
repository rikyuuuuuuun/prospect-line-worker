import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { Window } from 'happy-dom';

const source = (await readFile(new URL('../src/index.js', import.meta.url), 'utf8')).replace(/^export \{ ReservationOutbox \} from .*;$/m, '').replace('export async function buildReservationAvailabilitySnapshot_', 'async function buildReservationAvailabilitySnapshot_').replace(/export async function /g, 'async function ').replace('export default {', 'globalThis.worker = {');
const route = 'b/tsuruse';
const good = () => ({ ok: true, availabilityProof:{payload:'fixture',signature:'fixture'}, policyExpiresAt:Date.now()+86400000, generatedAt: Date.now(), dates: [{value:'2026-09-20',label:'9月20日'}], classes: [{value:'前半',status:'open'},{value:'後半',status:'waitlist'}] });
const deferred = () => { let resolve, reject; const promise = new Promise((yes,no) => {resolve=yes;reject=no}); return {promise,resolve,reject}; };
const settle = () => new Promise(resolve => setImmediate(resolve));
function workerContext(extra = {}) {
  const context = { console:{error(){},warn(){}}, Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout, Date, crypto:globalThis.crypto, ...extra };
  vm.createContext(context);vm.runInContext(source,context);return context;
}
function browser(t, {init = async()=>{}, fetch = async()=>Response.json(good()), session=async()=>Response.json({ok:true,identityProof:{payload:'session',signature:'test'},expiresAt:Date.now()+900000}), url='https://fixture.invalid/reserve?route='+route, sdk=true, permission=async()=>({state:'granted'}), chat=async()=>{}, storage=new Map(), receiptStorage} = {}) {
  const dom = new Window({url,settings:{disableJavaScriptEvaluation:true,disableJavaScriptFileLoading:true,disableCSSFileLoading:true}});
  t.after(()=>dom.happyDOM.abort());
  const html=workerContext().buildReservationHtml_('fixture-liff');
  dom.document.write(html);
  const sdkScripts=[];
  if(!sdk)dom.document.head.appendChild=node=>{sdkScripts.push(node);return node};
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let nextTimer=0;const timers=new Map();const marks=[];const calls=[];
  const liff={init:(...args)=>{calls.push('init');return init(...args)},isInClient:()=>true,isLoggedIn:()=>true,getContext:()=>({type:'utou'}),getIDToken:()=>'fixture-token',permission:{query:(...args)=>{calls.push('permission');return permission(...args)}},sendMessages:async()=>{calls.push('chat');return chat()}};
  const c={document:dom.document, location:new URL(url), URL, URLSearchParams, AbortController, crypto:globalThis.crypto, console:{error(){},warn(){}}, performance:{mark:name=>marks.push(name)},
    localStorage:receiptStorage||dom.localStorage,
    sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    fetch:(...args)=>{calls.push(args[0]);return args[0]==='/api/reservations/session'?session(...args):fetch(...args)},
    setTimeout:(fn,ms)=>{const id=++nextTimer;timers.set(id,{fn,ms});return id},clearTimeout:id=>timers.delete(id),
    addEventListener:dom.addEventListener.bind(dom), ...(sdk?{liff}:{})};
  c.window=c;vm.createContext(c);vm.runInContext(script,c);
  return {c,dom,html,calls,marks,timers,sdkScripts,element:id=>dom.document.getElementById(id),run:code=>vm.runInContext(code,c),fire:ms=>{for(const [id,timer] of [...timers])if(timer.ms===ms){timers.delete(id);timer.fn()}},event:(id,type)=>dom.document.getElementById(id).dispatchEvent(new dom.Event(type,{cancelable:true}))};
}

test('HTML is independent of LINE and GAS and does not block parsing on the SDK',async()=>{
  const c=workerContext({fetch:()=>{throw Error('must not call upstream')}});
  const response=await c.worker.fetch(new Request('https://fixture.invalid/reserve'),{LIFF_ID:'fixture'},{});
  const html=await response.text();
  assert.equal(response.status,200);
  assert.match(html,/<form id="reservationForm">/);
  assert.doesNotMatch(html,/<script[^>]+src=/);
});

test('children can be entered while LINE is pending; public availability starts immediately',async t=>{
  const init=deferred();const b=browser(t,{init:()=>init.promise});await settle();
  assert.equal(b.element('reservationForm').classList.contains('hidden'),false);
  assert.ok(b.dom.document.querySelector('.child-name'));
  assert.ok(b.calls.includes('/api/reservations/availability'));
  assert.equal(b.run('availabilityReady'),true);
  assert.equal(b.element('submitButton').disabled,true);
  b.dom.document.querySelector('.child-name').value='入力を保持';
  init.resolve();await settle();
  assert.equal(b.element('submitButton').disabled,false);
  assert.equal(b.dom.document.querySelector('.child-name').value,'入力を保持');
  assert.equal(b.calls.includes('permission'),true);
});

test('a slow GAS response does not delay LINE initialization or hide the form',async t=>{
  const data=deferred();const b=browser(t,{fetch:()=>data.promise});await settle();
  assert.equal(b.run('lineReady'),true);
  assert.equal(b.element('reservationForm').classList.contains('hidden'),false);
  assert.equal(b.element('submitButton').disabled,true);
  data.resolve(Response.json(good()));await settle();assert.equal(b.element('submitButton').disabled,false);
});

test('pending LIFF initialization is never duplicated, and late success recovers',async t=>{
  const init=deferred();const b=browser(t,{init:()=>init.promise});await settle();
  b.fire(12000);b.run('connectLine();connectLine()');await settle();
  assert.equal(b.calls.filter(x=>x==='init').length,1);
  assert.match(b.element('lineStatus').textContent,/応答が遅れ/);
  init.resolve();await settle();
  assert.equal(b.element('lineStatus').classList.contains('hidden'),true);
  assert.equal(b.element('submitButton').disabled,false);
});

test('a rejected LIFF init can be retried without re-fetching dates or losing input',async t=>{
  let attempts=0;const b=browser(t,{init:async()=>{if(++attempts===1)throw Error('network')}});await settle();
  b.dom.document.querySelector('.child-name').value='入力を保持';
  assert.equal(b.element('retryLineButton').classList.contains('hidden'),false);
  b.event('retryLineButton','click');await settle();
  assert.equal(attempts,2);assert.equal(b.calls.filter(x=>x==='/api/reservations/availability').length,1);
  assert.equal(b.dom.document.querySelector('.child-name').value,'入力を保持');
  assert.equal(b.element('submitButton').disabled,false);
});

test('availability timeout preserves input, retry does not repeat LINE initialization',async t=>{
  let attempts=0;const b=browser(t,{fetch:async(_url,opts)=>{
    if(++attempts===1)return new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError'))));
    return Response.json(good());
  }});await settle();
  b.dom.document.querySelector('.child-name').value='入力を保持';
  b.fire(10000);await settle();
  assert.equal(b.element('retryAvailabilityButton').classList.contains('hidden'),false);
  assert.equal(b.element('reservationForm').classList.contains('hidden'),false);
  assert.equal(b.element('submitButton').disabled,true);
  b.event('retryAvailabilityButton','click');b.event('retryAvailabilityButton','click');await settle();
  assert.equal(attempts,2);assert.equal(b.calls.filter(x=>x==='init').length,1);
  assert.equal(b.dom.document.querySelector('.child-name').value,'入力を保持');
  assert.equal(b.element('submitButton').disabled,false);
});

test('SDK failure permits public form entry and controlled script retry',async t=>{
  const b=browser(t,{sdk:false});await settle();
  assert.equal(b.run('availabilityReady'),true);
  b.fire(12000);b.run('connectLine()');assert.equal(b.sdkScripts.length,1);
  b.sdkScripts[0].onerror();await settle();assert.equal(b.element('retryLineButton').classList.contains('hidden'),false);
  b.event('retryLineButton','click');b.event('retryLineButton','click');await settle();
  assert.equal(b.sdkScripts.length,2);
  assert.equal(b.element('reservationForm').classList.contains('hidden'),false);
  assert.equal(b.element('submitButton').disabled,true);
});

test('primary redirect without a route still initializes LIFF, and never reads an unknown route',async t=>{
  const b=browser(t,{url:'https://fixture.invalid/reserve'});await settle();
  assert.equal(b.calls.filter(x=>x==='init').length,1);
  assert.equal(b.calls.some(x=>x.startsWith('/api/')),false);
  assert.equal(b.element('submitButton').disabled,true);
});

test('query, primary liff.state and path forms preserve the venue without URL mutation',async t=>{
  for(const path of ['/reserve?route=b%2Ftsuruse','/reserve?liff.state=%3Froute%3Db%252Ftsuruse','/reserve?liff.state=%2Freserve%2Fb%2Ftsuruse','/reserve?liff.state=%2Fb%2Ftsuruse','/reserve/b/tsuruse']){
    const url='https://fixture.invalid'+path;const b=browser(t,{url});await settle();
    assert.equal(b.run('routeKey'),route);assert.equal(b.c.location.href,url);
    assert.equal(b.calls.filter(x=>x==='/api/reservations/availability').length,1);
  }
});

test('all-closed availability cannot enable submission',async t=>{
  const b=browser(t,{fetch:async()=>Response.json({...good(),classes:[{value:'前半',status:'closed'}]})});await settle();
  assert.equal(b.element('submitButton').disabled,true);
  assert.match(b.element('availabilityStatus').textContent,/受付は停止/);
});

test('LIFF redirects preserve only a short-lived unsent draft, isolated by venue',async t=>{
  const storage=new Map();const first=browser(t,{storage});await settle();
  first.dom.document.querySelector('.child-name').value='入力を保持';
  first.run('saveDraft()');assert.equal(storage.size,1);
  assert.doesNotMatch([...storage.values()][0],/fixture-token|idToken|requestId/);
  const other=browser(t,{storage,url:'https://fixture.invalid/reserve?route=b/meiho'});await settle();
  assert.equal(other.dom.document.querySelector('.child-name').value,'');
  const next=browser(t,{storage});await settle();
  assert.equal(next.dom.document.querySelector('.child-name').value,'入力を保持');assert.equal(storage.size,0);
  next.run('pendingRequestId="already-attempted";saveDraft()');assert.equal(storage.size,0);
});

test('expired drafts and denied session storage never block the form',async t=>{
  const key='prospect:reservation-draft:v1:'+route;
  const storage=new Map([[key,JSON.stringify({savedAt:Date.now()-1800001,children:[{name:'expired'}]})]]);
  const b=browser(t,{storage});await settle();
  assert.equal(b.dom.document.querySelector('.child-name').value,'');assert.equal(storage.size,0);
  b.c.sessionStorage={getItem(){throw Error('denied')},setItem(){throw Error('denied')},removeItem(){throw Error('denied')}};
  b.run('saveDraft();restoreDraft()');assert.equal(b.element('submitButton').disabled,false);
});

test('cache failure does not discard good availability; POST never receives the internal 24h TTL',async()=>{
  const c=workerContext({caches:{default:{match:async()=>{throw Error('cache failure')},put:async()=>{throw Error('cache full')}}}});
  c.forwardAvailabilityToGas_=async()=>good();
  const response=await c.handleReservationAvailability_(new Request('https://fixture.invalid/api/reservations/availability',{method:'POST',body:JSON.stringify({route})}),{GAS_FORWARD_KEY:'fixture-signing-key'},{});
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('x-prospect-cache'),'MISS');
  assert.match(response.headers.get('server-timing'),/^availability;dur=\d+, edge;dur=\d+, gas;dur=\d+$/);
});

test('a fresh edge hit does not reach GAS or LINE',async()=>{
  const c=workerContext();c.caches={default:{match:async()=>c.reservationAvailabilityResponse_(good(),Date.now())}};
  c.forwardAvailabilityToGas_=async()=>{throw Error('must not fetch')};
  const response=await c.handleReservationAvailability_(new Request('https://fixture.invalid/api/reservations/availability',{method:'POST',body:JSON.stringify({route})}),{GAS_FORWARD_KEY:'fixture-signing-key'},{});
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('x-prospect-cache'),'HIT');
});

test('availability budget cancels a stalled response body and never retries a timed-out GAS run',async()=>{
  let cancel,calls=0;
  const c=workerContext({setTimeout:fn=>{cancel=fn;return 1},clearTimeout(){},fetch:async(_url,{signal})=>{
    calls++;return {ok:true,text:()=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError'))))};
  }});
  const result=c.forwardAvailabilityToGas_({GAS_WEBHOOK_URL:'https://fixture.invalid/gas',GAS_FORWARD_KEY:'fixture'},route,'{}');
  await settle();cancel();await assert.rejects(result,/gas_timeout/);assert.equal(calls,1);
});

test('age-verification refresh shares the initial request deadline',async()=>{
  const c=workerContext();const deadlines=[];const requestBodies=[];
  c.forwardAvailabilityToGas_=async(_env,_route,body,deadline)=>{deadlines.push(deadline);requestBodies.push(JSON.parse(body).source);return {...good(),generatedAt:deadlines.length===1?0:Date.now()}};
  const deadline=Date.now()+8000;
  await c.loadReservationAvailabilityPayload_({},route,false,deadline);
  assert.deepEqual(deadlines,[deadline,deadline]);assert.deepEqual(requestBodies,['reservation_availability','reservation_availability_refresh']);
});

function fillWaitlist(b){
  b.dom.document.querySelector('.child-name').value='検証用';b.dom.document.querySelector('.child-grade').value='1年生';
  b.element('discoverySource').value='チラシ';b.event('discoverySource','change');
  b.element('className').value='後半';b.event('className','change');
}

test('discovery choices require a selection and show an optional referrer only for referrals',async t=>{
  const b=browser(t);await settle();fillWaitlist(b);
  const source=b.element('discoverySource'),referrer=b.element('referrer');
  assert.deepEqual(Array.from(source.options,o=>o.value),['','チラシ','紹介','その他']);
  source.value='';assert.equal(source.checkValidity(),false);
  for(const value of ['チラシ','紹介','その他']){
    source.value=value;b.event('discoverySource','change');
    assert.equal(b.element('referrerField').classList.contains('hidden'),value!=='紹介');
    assert.equal(referrer.disabled,value!=='紹介');assert.equal(referrer.required,false);
    assert.equal(b.element('reservationForm').checkValidity(),true);
  }
});

test('referrals restore their source and optional name, including drafts from the previous form',async t=>{
  const storage=new Map(),b=browser(t,{storage});await settle();fillWaitlist(b);
  b.element('discoverySource').value='紹介';b.event('discoverySource','change');
  b.element('referrer').value='検証用紹介者';b.run('saveDraft()');
  const next=browser(t,{storage});await settle();
  assert.equal(next.element('discoverySource').value,'紹介');
  assert.equal(next.element('referrer').value,'検証用紹介者');
  assert.equal(next.element('referrer').disabled,false);
  const key='prospect:reservation-draft:v1:'+route;
  storage.set(key,JSON.stringify({savedAt:Date.now(),children:[{name:'検証用',grade:'1年生'}],referrer:'旧フォームの紹介者'}));
  const legacy=browser(t,{storage});await settle();
  assert.equal(legacy.element('discoverySource').value,'紹介');
  assert.equal(legacy.element('referrer').value,'旧フォームの紹介者');
});

test('submission and LINE receipt retain the chosen source and exclude hidden referrer names',async t=>{
  const b=browser(t);await settle();fillWaitlist(b);
  b.element('discoverySource').value='紹介';b.event('discoverySource','change');
  b.element('referrer').value='検証用紹介者';
  b.element('discoverySource').value='その他';b.event('discoverySource','change');
  let payload;
  b.c.fetch=async(path,options)=>{
    assert.equal(path,'/api/reservations');payload=JSON.parse(options.body);
    return Response.json({ok:true,receiptId:'FORM-'+payload.requestId});
  };
  b.event('reservationForm','submit');await settle();
  assert.equal(payload.discoverySource,'その他');assert.equal(payload.referrer,'');
  assert.match(b.run('pendingChatMessage'),/クラブを知ったきっかけ：その他/);
  assert.doesNotMatch(b.run('pendingChatMessage'),/検証用紹介者/);
});
test('submit sends full chat immediately even if permission query and ledger never return',async t=>{
  const permission=deferred(),save=deferred();
  const b=browser(t,{permission:()=>permission.promise,fetch:async path=>path==='/api/reservations'?save.promise:
    Response.json({ok:true,known:false,received:true,...good()})});
  await settle();fillWaitlist(b);
  const messages=[];b.c.liff.sendMessages=async input=>{messages.push(input[0].text)};
  b.event('reservationForm','submit');
  assert.equal(messages.length,1);
  assert.match(messages[0],/検証用/);assert.match(messages[0],/受付番号：FORM-CF-/);
  assert.equal(b.calls.includes('/api/reservations'),false);
  b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations').length,1);
  assert.equal(b.element('closeButton').classList.contains('hidden'),true);
  b.fire(0);await settle();
  assert.equal(b.element('closeButton').classList.contains('hidden'),false);
  save.resolve(Response.json({ok:true}));permission.resolve({state:'granted'});await settle();
  assert.equal(messages.length,1);
  assert.equal(b.element('closeButton').classList.contains('hidden'),false);
});
test('pending chat receipt cannot be duplicated after watchdog; late success recovers',async t=>{
  const chat=deferred();const b=browser(t,{chat:()=>chat.promise});await settle();fillWaitlist(b);
  b.event('reservationForm','submit');await settle();
  assert.equal(b.element('success').classList.contains('hidden'),false);
  b.fire(2500);b.event('retryChatButton','click');b.event('retryChatButton','click');await settle();
  assert.equal(b.calls.filter(x=>x==='chat').length,1);
  chat.resolve();await settle();assert.ok(b.marks.includes('reservation:receipt-sent'));
  assert.equal(b.element('retryChatButton').classList.contains('hidden'),true);
});
test('receipt failure retries only the receipt and never repeats the saved reservation',async t=>{
  let sends=0;const b=browser(t,{chat:async()=>{if(++sends===1)throw Error('network')}});await settle();fillWaitlist(b);
  b.event('reservationForm','submit');await settle();assert.match(b.element('chatStatus').textContent,/会場から返信/);
  b.event('retryChatButton','click');b.event('retryChatButton','click');await settle();
  assert.equal(sends,2);assert.equal(b.calls.filter(x=>x==='/api/reservations').length,1);
});
test('ledger failure never resends chat or claims receipt; retry preserves the request id',async t=>{
  const payloads=[];const b=browser(t,{fetch:async(path,opts)=>{
    if(path==='/api/reservations'){payloads.push(JSON.parse(opts.body));return Response.json({ok:false,message:'gas_timeout'},{status:502})}
    return Response.json(good());
  }});await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.equal(b.element('closeButton').classList.contains('hidden'),true);assert.equal(b.calls.filter(x=>x==='chat').length,1);
  b.fire(600);await settle();
  assert.equal(payloads.length,2);assert.equal(payloads[0].requestId,payloads[1].requestId);
  assert.equal(b.element('submitButton').disabled,true);
  assert.equal(b.calls.filter(x=>x==='chat').length,1);
  assert.deepEqual(payloads[0].availabilityProof,good().availabilityProof);
});
test('expired policy refreshes in place, preserves child input and requires review before any save',async t=>{
  const b=browser(t);await settle();fillWaitlist(b);b.run('policyExpiresAt=Date.now()-1');
  b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.includes('/api/reservations'),false);
  assert.equal(b.calls.filter(x=>x==='/api/reservations/availability').length,2);
  assert.equal(b.dom.document.querySelector('.child-name').value,'検証用');
  assert.equal(b.element('className').value,'後半');assert.match(b.element('status').textContent,/もう一度送信/);
});
test('server policy rejection shows a schedule warning without duplicating the chat',async t=>{
  const b=browser(t,{fetch:async path=>path==='/api/reservations'?Response.json({ok:false,message:'availability_policy_expired'},{status:409}):Response.json(good())});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations').length,1);
  assert.equal(b.calls.filter(x=>x==='/api/reservations/availability').length,1);
  assert.equal(b.dom.document.querySelector('.child-name').value,'検証用');
  assert.match(b.element('ledgerNotice').textContent,/日程/);assert.equal(b.calls.filter(x=>x==='chat').length,1);
});

test('LINE identity is prepared during entry; the close action waits for the venue acknowledgement',async t=>{
  let payload;
  const b=browser(t,{fetch:async(path,options)=>{
    if(path==='/api/reservations'){payload=JSON.parse(options.body);return Response.json({ok:true,receiptId:'FORM-test',receptionType:'waitlist'})}
    if(path==='/api/reservations/chat-receipt')return Response.json({ok:true,received:true});
    return Response.json(good());
  }});await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations/session').length,1);
  assert.equal(b.calls.includes('/api/reservations'),false);
  assert.ok(b.marks.includes('reservation:identity-ready'));
  fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations/session').length,1);
  assert.equal(payload.idToken,undefined);assert.ok(payload.identityProof);
  assert.equal(b.element('receiptNumber').textContent,'受付番号：FORM-'+payload.requestId);
  assert.equal(b.element('closeButton').classList.contains('hidden'),true);
  b.fire(0);await settle();
  assert.match(b.element('success').textContent,/閉じて大丈夫/);
  assert.equal(b.element('closeButton').classList.contains('hidden'),false);
});

test('denied permission offers the correct official chat without putting child or referrer names in the URL',async t=>{
  const b=browser(t,{permission:async()=>({state:'denied'}),url:'https://fixture.invalid/reserve?route=a/kamekubo'});
  await settle();fillWaitlist(b);
  b.event('reservationForm','submit');await settle();
  assert.equal(b.element('manualReceipt').classList.contains('hidden'),false);
  assert.equal(b.element('closeButton').classList.contains('hidden'),true);
  const url=new URL(b.element('openReceiptChat').href);
  assert.equal(decodeURIComponent(url.pathname),'/R/oaMessage/@555byzyl/');
  assert.match(decodeURIComponent(url.search),/受付番号：FORM-/);
  assert.doesNotMatch(decodeURIComponent(url.search),/検証用/);
  assert.match(b.element('receiptText').value,/検証用/);
  assert.equal(b.calls.filter(v=>v==='/api/reservations').length,1);
});

test('a lost send is retried once; a delayed signed receipt prevents a second post',async t=>{
  let received=false,sends=0;
  const b=browser(t,{chat:async()=>{sends++;throw Error('connection lost')},fetch:async path=>
    path==='/api/reservations/chat-receipt'?Response.json({ok:true,known:true,received}):Response.json(good())});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.equal(sends,1);
  received=true;b.fire(1500);await settle();
  assert.equal(sends,1);assert.equal(b.element('closeButton').classList.contains('hidden'),false);
});

test('reopening offers a receipt-only recovery for the signed owner and does not store the family details',async t=>{
  const receiptStorage=Object.create({getItem(k){return this[k]??null},setItem(k,v){this[k]=v},removeItem(k){delete this[k]}});
  let known=false;
  const fetch=async path=>path==='/api/reservations/chat-receipt'?Response.json({ok:true,known,received:false}):Response.json(good());
  const b=browser(t,{receiptStorage,fetch});await settle();fillWaitlist(b);
  b.event('reservationForm','submit');await settle();
  assert.equal(Object.keys(receiptStorage).length,1);
  assert.doesNotMatch(JSON.stringify(receiptStorage),/検証用|fixture-token|synthetic|children/);
  const other=browser(t,{receiptStorage,fetch});await settle();
  assert.equal(other.element('previousReceipts').children.length,0);
  known=true;
  const owner=browser(t,{receiptStorage,fetch});await settle();
  const link=owner.element('previousReceipts').querySelector('a');
  assert.match(decodeURIComponent(link.href),/oaMessage\/@701ybbjf\/.*受付番号：FORM-/s);
  assert.equal(owner.calls.includes('/api/reservations'),false);
});

test('clicking during identity preparation shares the request and cannot create an unauthenticated booking',async t=>{
  const auth=deferred();const b=browser(t,{session:()=>auth.promise});await settle();
  fillWaitlist(b);b.event('reservationForm','submit');b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations/session').length,1);
  assert.equal(b.calls.includes('/api/reservations'),false);
  auth.resolve(Response.json({ok:true,identityProof:{payload:'session',signature:'test'},expiresAt:Date.now()+900000}));await settle();
  assert.equal(b.calls.filter(x=>x==='/api/reservations').length,1);
});

test('failed identity preparation never saves, preserves input, and still sends one chat',async t=>{
  let attempts=0;
  const b=browser(t,{session:async()=>++attempts<3?Response.json({ok:false,message:'line_identity_temporarily_unavailable'},{status:502}):Response.json({ok:true,identityProof:{payload:'session',signature:'test'},expiresAt:Date.now()+900000})});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.includes('/api/reservations'),false);
  assert.equal(b.dom.document.querySelector('.child-name').value,'検証用');
  b.event('reservationForm','submit');await settle();
  assert.equal(b.calls.filter(x=>x==='chat').length,1);assert.equal(b.calls.includes('/api/reservations'),false);
});

test('a resolved SDK call is not a signed receipt; returning online checks without another send',async t=>{
  let received=false;
  const b=browser(t,{fetch:async path=>path.endsWith('/chat-receipt')?
    Response.json({ok:true,known:true,received}):Response.json(good())});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  assert.match(b.element('successTitle').textContent,/閉じない/);
  b.fire(2500);await settle();
  assert.match(b.element('successTitle').textContent,/控えを確認/);
  received=true;b.dom.dispatchEvent(new b.dom.Event('online'));await settle();
  assert.match(b.element('successTitle').textContent,/キャンセル待ちの申込みが会場に届きました/);
  assert.equal(b.calls.filter(x=>x==='chat').length,1);
  assert.equal(b.calls.filter(x=>x==='/api/reservations').length,1);
});

test('manual handoff after a rejected chat prevents a delayed second automatic attempt',async t=>{
  const b=browser(t,{chat:async()=>{throw Error('network')}});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  b.event('openReceiptChat','click');b.fire(1500);await settle();
  assert.equal(b.calls.filter(x=>x==='chat').length,1);
  assert.equal(b.element('closeButton').classList.contains('hidden'),true);
});

test('two lost HTTP responses recover the same accepted request and send the receipt once',async t=>{
  const ids=new Set();
  const b=browser(t,{fetch:async(path,opts)=>{
    if(path==='/api/reservations'){ids.add(JSON.parse(opts.body).requestId);throw Error('offline')}
    if(path.endsWith('/chat-receipt'))return Response.json({ok:true,known:ids.has(JSON.parse(opts.body).requestId),received:false});
    return Response.json(good());
  }});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  b.fire(600);await settle();
  assert.equal(ids.size,1);assert.equal(b.calls.filter(x=>x==='chat').length,1);
  assert.equal(b.element('receiptNumber').textContent,'受付番号：FORM-'+[...ids][0]);
});

test('duplicate acceptance with an existing acknowledgement never sends again',async t=>{
  const b=browser(t,{fetch:async path=>path==='/api/reservations'?Response.json({ok:true,duplicate:true}):
    path.endsWith('/chat-receipt')?Response.json({ok:true,known:true,received:true}):Response.json(good())});
  await settle();fillWaitlist(b);b.event('reservationForm','submit');await settle();
  b.fire(0);await settle();assert.equal(b.calls.filter(x=>x==='chat').length,1);
  assert.equal(b.element('closeButton').classList.contains('hidden'),false);
});
