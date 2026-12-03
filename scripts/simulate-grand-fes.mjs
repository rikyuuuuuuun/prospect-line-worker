// Local only: npm is unnecessary. Pass the matching prospect-gas checkout as the first argument.
// Node 22+, actual event intake and Apps Script code with a virtual clock, mocked Sheets/transport.
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {MemoryStorage} from './fixtures/grand-fes-storage.mjs';
register('./fixtures/cloudflare-loader.mjs',import.meta.url);
const {GrandFesIntake}=await import('../src/grand-fes-intake.js');
if(!process.argv[2]) throw Error('Pass the matching prospect-gas checkout directory.');
const gasRoot=resolve(process.argv[2]);
const {venueLinks}=await import('../src/grand-fes-venues.js');
const gasLinks=readFileSync(resolve(gasRoot,'apps/line-intake-gateway/src/GrandFesVenueLinks.gs'),'utf8');
const distributed=Object.fromEntries([...gasLinks.matchAll(/'([a-f0-9]{16})'\s*:\s*'([^']+)'/g)].map(m=>[m[1],m[2]]));
assert.deepEqual(venueLinks,distributed,'venue distribution codes drifted from GAS');
const {fixture,user,order,backupResponse}=await import(pathToFileURL(resolve(gasRoot,'scripts/fixtures/grand-fes-runtime.mjs')));
assert.deepEqual(readFileSync(new URL('../fixtures/grand-fes-order-contract.mjs',import.meta.url),'utf8').replaceAll('\r\n','\n'),
  readFileSync(resolve(gasRoot,'fixtures/grand-fes-order-contract.mjs'),'utf8').replaceAll('\r\n','\n'));
const start=Date.parse('2026-12-20T12:00:00+09:00');
const RealDate=Date,log=console.log.bind(console);
const percentile=(values,p)=>values.toSorted((a,b)=>a-b)[Math.ceil(values.length*p)-1];
const flush=()=>new Promise(r=>setImmediate(r));

async function simulate(n,mode) {
  let now=start,active=null,request=0,failIndex=0;
  const f=fixture(),storage=new MemoryStorage(), events=[],accepted=new Map(),written=new Map(),queued=[],faults=[];
  const acceptLatency=[];
  const queue={
    async sendBatch(batch) {
      queued.push(...batch.map(m=>m.body));
    }
  };
  const env={GAS_WEBHOOK_URL:'https://gas.invalid/exec',GAS_FORWARD_KEY:'offline-fixture',GRAND_FES_RECEIPTS:queue};
  const create=()=>new GrandFesIntake({storage},env);
  let intake=create();
  const later=(at,fn)=>events.push({at,fn});
  const laterResult=(delay,fn)=>new Promise((yes,no)=>later(now+delay,()=>{try{yes(fn());}catch(e){no(e);}}));
  const idsByCode=new Map();
  for(let i=0;i<n;i++) {
    const opened=i<Math.ceil(n*.6)?0:Math.floor(300000*(i-Math.ceil(n*.6)+1)/(n-Math.ceil(n*.6)));
    // Parent starts typing when the form opens. Use a fixed, repeatable distribution
    // of 25–115 seconds, and separately test an explicit zero-typing-time cliff.
    const typing=mode==='burst'?0:25000+((i*7919)%90000);
    const at=start+opened+typing;
    const num=i+1,applicant=user(num),code=num.toString(16).padStart(32,'0');
    const input=order(num,['arena']);input.children[0].name='模擬 '+num;input.school='';
    const payload={code,order:input,additional:false,venueLink:'bdbbe49665b70c98'};
    idsByCode.set(code,applicant);
    later(at,async()=>{
      const began=performance.now();
      const result=await intake.accept(applicant,payload,false,at);
      acceptLatency.push(performance.now()-began);
      assert.equal(result.code,code);accepted.set(applicant,at);
      if(num%9===0) later(now+1100,async()=>{
        const retry=await intake.accept(applicant,payload,false,now);
        assert.equal(retry.code,code);
      });
    });
  }
  // Pass the actual backup-form answers through GAS validation and the shared intake.
  // The same verified response is delivered twice, near the parking limit in the 240-family run.
  const formAt=start+(n===240?199000:120000);
  const formDelivery=mode==='outage'?Math.max(formAt,start+300000):formAt;
  const formUser='FORM-'+f.context.prospectLineDigest_('2026-12-20T12:00:00+09:00|sample@example.invalid');
  for(const offset of [0,900])later(formDelivery+offset,async()=>{
    const record=backupResponse({id:'offline-form',at:new RealDate(formAt).toISOString(),siblings:false});
    const answers=Object.fromEntries(record.getItemResponses().map(r=>[r.getItem().getTitle(),r.getResponse()]));
    await intake.acceptForm(formUser,f.context.grandFesBackupOrder_(answers),formAt);
  });
  const publicLogs=[];
  console.log=data=>{if(typeof data==='string' && data.startsWith('{'))publicLogs.push(JSON.parse(data));};
  const transport=async(url,opts)=>{
    assert.equal(new URL(url).hostname,'gas.invalid','no external transport');
    const payload=JSON.parse(opts.body);
    if(payload.source==='grand_fes_intake_seed') {
      const result=f.context.doPost({parameter:{key:'fixture-forward-key-long-enough',route:'a/saitama-shibakawa'},
        postData:{contents:JSON.stringify(payload)}});
      assert.ok(result?.ok,'the fixture should load the current GAS schema');return Response.json(result);
    }
    assert.equal(payload.source,'grand_fes_confirm_batch');
    const entries=payload.entries;request++;
    assert.ok(entries.length>=1&&entries.length<=50);
    assert.ok(entries.every((e,i)=>i===0 || e.at>entries[i-1].at));
    let fault;
    if(mode==='outage' && now<start+300000) fault='outage';
    else if(mode==='mixed') {
      const plan=[[0,'503'],[60000,'fes_busy'],[130000,'429'],[210000,'disconnect'],[235000,'after-write']];
      if(failIndex<plan.length && now-start>=plan[failIndex][0]) fault=plan[failIndex++][1];
    }
    if(fault)faults.push(fault);
    const duration=!fault||fault==='after-write'?15000:100;
    return laterResult(duration,()=>{
      if(['outage','503','429'].includes(fault))return new Response(null,{status:fault==='429'?429:503});
      if(fault==='fes_busy')return Response.json({ok:false,message:'fes_busy'});
      if(fault==='disconnect')throw new TypeError('synthetic network interruption');
      const result=f.batch(payload.source,entries);
      assert.equal(result.ok,true);
      assert.ok(result.results.every(r=>r.state==='confirmed'),JSON.stringify(result.results.filter(r=>r.state!=='confirmed')));
      for(const r of result.results) {
        const applicant=idsByCode.get(r.code);
        if(applicant && !written.has(applicant)) written.set(applicant,now);
      }
      if(fault==='after-write')throw Error('lost response after atomic sheet write');
      return Response.json(result);
    });
  };
  const previousFetch=globalThis.fetch;
  globalThis.fetch=transport;
  globalThis.Date=class extends RealDate {
    constructor(...args){super(...(args.length?args:[now]));}
    static now(){return now;}
  };
  try {
    // Provisioned once before the event. Acceptance during the five-minute simulated
    // GAS outage must not depend on retrieving the pre-existing ledger again.
    if(intake.ensureSeed) await intake.ensureSeed(false);
    let guard=0;
    while(events.length || active || storage.alarmAt!==null) {
      if(++guard>20000)throw Error('event loop did not converge');
      events.sort((a,b)=>a.at-b.at);
      const nextEvent=events[0]?.at??Infinity;
      const nextAlarm=(!active && storage.alarmAt!==null)?storage.alarmAt:Infinity;
      if(nextEvent===Infinity && nextAlarm===Infinity){await flush();continue;}
      now=Math.max(now,Math.min(nextEvent,nextAlarm));
      f.time(new RealDate(now).toISOString());
      if(nextEvent<=nextAlarm){
        const {fn}=events.shift();await fn();
      } else {
        storage.alarmAt=null;
        active=intake.alarm().finally(()=>{active=null;});
        // Every invocation after the first uses a new object instance and the same store.
      }
      await flush();
      if(!active)intake=create();
      assert.ok(now-start<3600000,'queue not draining in one simulated hour');
    }
    const state=await intake.health();
    assert.equal(state.pending,0);assert.equal(state.review,0);
    const entries=f.rows.slice(1),line=entries.filter(r=>r[11]!=='google-form'),form=entries.filter(r=>r[11]==='google-form');
    assert.equal(accepted.size,n);assert.equal(written.size,n);assert.equal(line.length,n);
    assert.equal(form.length,1);
    assert.equal(new Set(entries.map(r=>r[0])).size,entries.length);
    assert.equal(new Set(line.map(r=>r[2])).size,n);
    assert.deepEqual(line.map(r=>r[2]),[...accepted.keys()],'ledger order differs from accepted arrival order');
    let waiting=false;
    for(const r of line){
      if(r[3]==='キャンセル待ち')waiting=true;
      else {assert.equal(r[3],'確保');assert.equal(waiting,false,'later applicant parked before an earlier waiter');}
    }
    const parked=entries.filter(r=>r[3]==='確保').length;
    assert.ok(parked<=185);
    assert.equal(queued.length,0,'automatic receipt delivery must not enqueue paid sends');
    const orderMeta=await storage.list({prefix:'order:'});
    for(const record of orderMeta.values()){
      assert.equal(record.state,'confirmed');assert.ok(!record.entry);
      assert.ok(!JSON.stringify(record).includes('模擬'));
    }
    const latency=[...accepted].map(([key,at])=>(written.get(key)-at)/1000);
    if(n===150 && (mode==='steady' || mode==='mixed'))assert.ok(percentile(latency,.95)<=60,'150-family ledger p95 exceeds 60s');
    const firstWait=entries.findIndex(r=>r[3]==='キャンセル待ち');
    const overtaken=firstWait>=0?entries.filter(r=>r[3]==='確保' && Number(r[1])>Number(entries[firstWait][1])).length:0;
    assert.equal(overtaken,0,'a later family received a place ahead of an earlier wait-listed family');
    if(mode==='mixed')for(const x of ['503','fes_busy','429','disconnect','after-write'])assert.ok(faults.includes(x),x);
    if(mode==='outage')assert.ok([...accepted.values()].filter(t=>t<start+300000).length>n/2);
    assert.ok(publicLogs.every(l=>!JSON.stringify(l).match(/09000000000|模擬 |U[0-9a-f]{32}/i)));
    return {mode,families:n,forms:form.length,loss:n-line.length,duplicateOrders:line.length-new Set(line.map(r=>r[2])).size,
      duplicateIds:entries.length-new Set(entries.map(r=>r[0])).size,parked,formOvertakeAtParkingCutoff:overtaken,
      attempts:request,faults:[...new Set(faults)],acceptedDuringOutage:mode==='outage'?[...accepted.values()].filter(t=>t<start+300000).length:undefined,
      ledgerP50Seconds:percentile(latency,.50),ledgerP95Seconds:percentile(latency,.95),ledgerMaxSeconds:Math.max(...latency),
      lastLedgerSeconds:(Math.max(...written.values())-start)/1000,acceptWallP95Ms:+percentile(acceptLatency,.95).toFixed(2)};
  } finally {globalThis.Date=RealDate;globalThis.fetch=previousFetch;console.log=log;}
}

const scenarios=[[100,'steady'],[150,'steady'],[240,'steady'],[100,'mixed'],[150,'mixed'],[240,'mixed'],[150,'outage'],[150,'burst']];
const runs=[];
for(const [n,mode] of scenarios) {
  const result=await simulate(n,mode);runs.push(result);log(JSON.stringify(result));
}

// Exercise the actual deployed v60 gateway and the pre-change queue consumer, pinned
// from the private repositories' existing git history. This never accesses the network.
async function compatibility() {
  const show=(repo,rev,file)=>execFileSync('git',['-C',repo,'show',rev+':'+file],{encoding:'utf8'});
  const gasFiles=['コード.gs','GrandFes2027.gs','GrandFesGoogleForm.gs','GrandFesVenueLinks.gs','GrandFesStaffLedger.gs'];
  const older=fixture(gasFiles.map(f=>show(gasRoot,'11f1fde','apps/line-intake-gateway/src/'+f)).join('\n'));
  const current=fixture();
  const workerRoot=new URL('../',import.meta.url);
  const srcUrl=text=>'data:text/javascript;base64,'+Buffer.from(text,'utf8').toString('base64');
  const {fileURLToPath}=await import('node:url');
  const js=file=>show(fileURLToPath(workerRoot),'8f1d45c','src/'+file);
  const pinnedQueue=js('grand-fes-queue.js').replace("'./grand-fes-line.js'",JSON.stringify(srcUrl(js('grand-fes-line.js'))));
  const {commitGrandFesBatch}=await import(srcUrl(pinnedQueue));
  const payload=order(11,['arena']);payload.children[0].name='互換';
  const options={additional:false,venueLink:'bdbbe49665b70c98'};
  const draft=current.raw('submit',11,payload,false,options);
  let ack=0,queued=0;
  const message={ack(){ack++;},retry(){assert.fail('legacy queue unexpectedly retried');}};
  const item={entry:{user:user(11),code:draft.confirmationCode,at:start,test:false,route:null,expectVenueChat:false},message};
  const queue={GRAND_FES_RECEIPTS:{async sendBatch(items){queued+=items.length;}}};
  const forward=async(_env,_route,body)=>{const {source,entries}=JSON.parse(body);return current.batch(source,entries);};
  for(let i=0;i<2;i++)await commitGrandFesBatch([item],queue,forward);
  assert.equal(current.rows.length,2);assert.equal(ack,2);assert.equal(queued,0);

  const env={GAS_WEBHOOK_URL:'https://gas.invalid/exec',GAS_FORWARD_KEY:'offline-fixture',GRAND_FES_RECEIPTS:{async sendBatch(){}}};
  const storage=new MemoryStorage(),intake=new GrandFesIntake({storage},env);
  let origin=current,loseDraftResponse=false;
  const previous=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    assert.equal(new URL(url).hostname,'gas.invalid');
    const data=origin.context.doPost({parameter:{key:'fixture-forward-key-long-enough',route:'a/saitama-shibakawa'},postData:{contents:init.body}});
    if(loseDraftResponse && JSON.parse(init.body).source==='grand_fes_submit') {
      loseDraftResponse=false;
      throw new TypeError('lost response to persisted legacy draft');
    }
    return Response.json(data);
  };
  console.log=()=>{};
  try {
    await intake.ensureSeed(false);
    origin=older;
    const code='e'.repeat(32);
    const result=await intake.accept(user(12),{...options,order:payload,code},false,start+1);
    assert.equal(result.state,'pending');
    await intake.alarm();assert.equal((await intake.health()).pending,1);
    assert.equal(older.rows.length,0);
    origin=current;
    const retryAt=await storage.getAlarm(),realNow=Date.now;
    Date.now=()=>retryAt;
    try {await intake.alarm();} finally {Date.now=realNow;}
    assert.equal((await intake.state(user(12),code,false)).state,'confirmed');
    assert.equal((await intake.health()).pending,0);
    assert.equal(current.rows.length,3);
    // The old gateway ignores a client-generated code. Lose its first staging
    // response, then race two submissions, losing one queue acknowledgement as well.
    // All committed envelopes must reference just one winning server-generated code.
    origin=older;loseDraftResponse=true;
    const clientCode='d'.repeat(32);
    const legacy={...options,order:payload,code:clientCode};
    const legacyQueue=[];
    env.LINE_WEBHOOK_QUEUE={async send(item){
      legacyQueue.push(item);
      if(legacyQueue.length===1)throw Error('lost acknowledgement of queued confirmation');
    }};
    await assert.rejects(intake.legacyOrder(user(13),legacy,false,start+3),/lost response/);
    const pair=await Promise.allSettled([
      intake.legacyOrder(user(13),legacy,false,start+4),intake.legacyOrder(user(13),legacy,false,start+5)]);
    assert.equal(pair.filter(p=>p.status==='fulfilled').length,1);
    assert.equal(pair.filter(p=>p.status==='rejected').length,1);
    const retried=await intake.legacyOrder(user(13),legacy,false,start+6);
    assert.notEqual(retried.code,clientCode);
    assert.equal(new Set(legacyQueue.map(q=>q.code)).size,1);
    assert.equal((await intake.state(user(13),clientCode)).code,retried.code);
    assert.equal((await intake.state(user(14),clientCode)).state,'missing');
    await assert.rejects(intake.legacyOrder(user(14),legacy,false,start+7),/fes_input/);
    await assert.rejects(intake.legacyOrder(user(13),{...legacy,order:{...payload,parking:false}},false,start+7),/fes_input/);
    for(const q of legacyQueue) {
      const result=older.batch('grand_fes_confirm_batch',[{...q,route:null}]);assert.equal(result.ok,true);
    }
    assert.equal(older.rows.length,2);
    const own=older.raw('receipt',13,undefined,false,{code:retried.code});
    assert.equal(own.receipt.id,'GF27-001');
    assert.throws(()=>older.raw('receipt',14,undefined,false,{code:retried.code}),/fes_no_receipt/);
  }finally{globalThis.fetch=previous;console.log=log;}
  return {compatibility:'v60 + new Worker, new GAS + previous Worker, and legacy concurrent retries against v60',
    mixedVersionOrders:2,concurrentLegacyOrders:1,duplicateIds:0,foreignReceiptVisible:false};
}
const versions=await compatibility();log(JSON.stringify(versions));
if(process.argv[3])writeFileSync(process.argv[3],JSON.stringify({clock:'virtual',gasServiceMs:15000,
  opensAtNoonFraction:.6,typingMs:[25000,115000],runs,versions},null,2)+'\n');
