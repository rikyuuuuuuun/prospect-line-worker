// Local synthetic browser benchmark. Supply a Chromium executable and playwright-core entry module.
// node scripts/benchmark-grand-fes-ui.mjs <output-directory> <browser-executable> <playwright-core-module>
// Requires the 1962cb9 baseline in the local git history. All HTTP traffic is served by the loopback fixture.
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';

const [output,browserExecutable,playwrightModule]=process.argv.slice(2);
if(!output || !browserExecutable || !playwrightModule) throw Error('Pass output directory, browser executable and playwright-core module path.');
const {chromium}=await import(pathToFileURL(path.resolve(playwrightModule)).href);
const repo=fileURLToPath(new URL('..',import.meta.url)),out=path.resolve(output);
const baseHtml=execFileSync('git',['show','1962cb9:src/grand-fes.html'],{cwd:repo,encoding:'utf8'});
const nextHtml=await readFile(path.join(repo,'src/grand-fes.html'),'utf8');
const opens=Date.parse('2026-12-20T12:00:00+09:00'),code='a'.repeat(32);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let fixture;
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  try {
    if(url.pathname==='/apply'){
      const html=(fixture.version==='before'?baseHtml:nextHtml)
        .replaceAll('https://static.line-scdn.net/liff/edge/2/sdk.js','/fixture-sdk.js')
        .replaceAll('https://static.line-scdn.net',origin)
        .replace('__FES_BOOT__',JSON.stringify({now:fixture.at,test:false,version:2}));
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});res.end(html);return;
    }
    if(url.pathname==='/fixture-sdk.js'){
      const f=fixture;
      await sleep(f.sdk);
      const js="window.liff={init:()=>new Promise(r=>setTimeout(r,800)),getIDToken:()=>'fake',getDecodedIDToken:()=>({sub:'simulation'}),getContext:()=>({}),isInClient:()=>true,isLoggedIn:()=>true};";
      res.writeHead(200,{'content-type':'application/javascript','cache-control':'no-store'});res.end(js);return;
    }
    if(url.pathname.startsWith('/grand-fes/') && /^\/grand-fes\/[\w.-]+$/.test(url.pathname)) {
      const data=await readFile(path.join(repo,'public',url.pathname));
      res.writeHead(200,{'content-type':url.pathname.endsWith('jpg')?'image/jpeg':'image/webp'});res.end(data);return;
    }
    if(url.pathname.startsWith('/api/grand-fes/')){
      const f=fixture,action=url.pathname.split('/').at(-1),chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const b=chunks.length?JSON.parse(Buffer.concat(chunks)):{};f.calls.push(action);
      let payload={ok:true};const parkingAvailability={state:'available',remaining:175,capacity:180};
      if(action==='time') payload={now:f.at};
      if(action==='parking') Object.assign(payload,{checkedAt:f.at,parkingAvailability});
      if(action==='session')Object.assign(payload,{identityProof:{payload:'stub',signature:'stub'},expiresAt:f.at+21600000});
      if(action==='state')Object.assign(payload,{state:'missing',hasHistory:false});
      if(action==='form'){
        await sleep(f.ledger);Object.assign(payload,{window:{state:'open',remainingMs:3600000},maxChildren:6,
          grades:['年少','年中','年長',...['小学','中学','高校'].flatMap((s,i)=>Array.from({length:i===0?6:3},(_,n)=>s+(n+1)+'年生')),'その他'],
          ticketFees:{arena:5000,festival:5000,none:4000},parkingFull:false,parkingAvailability});
      }
      if(action==='submit'){await sleep(f.writeMs);f.ledgerCompleted=true;Object.assign(payload,{confirmationCode:code});}
      if(action==='confirm')Object.assign(payload,{queued:true});
      if(action==='order'){
        setTimeout(()=>{f.ledgerCompleted=true;},f.writeMs).unref();
        Object.assign(payload,{state:'pending',code:b.code});
      }
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(payload));return;
    }
    res.writeHead(404);res.end();
  }catch(e){if(!res.headersSent)res.writeHead(500);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:path.resolve(browserExecutable),args:['--disable-background-networking']});
const stats={start:[],countdown:[],accept:[],layout:[]};await mkdir(out,{recursive:true});
async function open(version,{width=390,at=opens+2000,sdk=0,ledger=3000,writeMs=15000}={}) {
  fixture={version,at,sdk,ledger,writeMs,calls:[]};
  const ctx=await browser.newContext({viewport:{width,height:844},deviceScaleFactor:1});
  const page=await ctx.newPage();const dev=await ctx.newCDPSession(page);
  await dev.send('Emulation.setCPUThrottlingRate',{rate:4});
  await dev.send('Network.enable');await dev.send('Network.emulateNetworkConditions',{offline:false,latency:60,downloadThroughput:1250000,uploadThroughput:1250000});
  await page.addInitScript(()=>{
    function seen() {
      for(const [id,key] of [['entry','entryAt'],['waiting','countAt'],['submitted','sentAt']]){
        const el=document.getElementById(id);
        if(el && !el.hidden && !window[key])window[key]=performance.now();
      }
    }
    new MutationObserver(seen).observe(document,{subtree:true,childList:true,attributes:true});
  });
  await page.goto(origin+'/apply?activity=grand-fes-2027',{waitUntil:'commit'});
  return {page,ctx};
}
try{
  for(const version of ['before','after']){
    for(let i=0;i<3;i++){
      const {page,ctx}=await open(version);
      await page.waitForFunction(()=>window.entryAt>0);
      const ms=Math.round(await page.evaluate(()=>window.entryAt));stats.start.push({version,ms});
      await ctx.close();
    }
    const {page,ctx}=await open(version,{at:opens-120000,sdk:8000});
    await page.waitForFunction(()=>window.countAt>0);
    stats.countdown.push({version,ms:Math.round(await page.evaluate(()=>window.countAt))});await ctx.close();
    const g=await open(version);
    await g.page.waitForFunction(()=>!document.getElementById('entry').hidden && !document.querySelector('#entry button[type=submit]').disabled);
    await g.page.evaluate(()=>{
      restoreInputs({children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',gender:'女',ticket:'arena'}],phone:'09000000000',extra:{arena:0,festival:0},parking:false});
      document.getElementById('entry').requestSubmit();
      document.getElementById('confirm').click();window.clickedAt=performance.now();document.getElementById('parkingSubmit').click();
    });
    await g.page.waitForFunction(()=>window.sentAt>0,null,{timeout:25000});
    assert.equal(Boolean(fixture.ledgerCompleted),version==='before');
    stats.accept.push({version,ms:Math.round(await g.page.evaluate(()=>window.sentAt-window.clickedAt)),calls:fixture.calls,ledgerCompleted:Boolean(fixture.ledgerCompleted)});await g.ctx.close();
  }
  for(const width of [320,390,1040]){
    const captures={};let baseline;
    for(const version of ['before','after']){
      const {page,ctx}=await open(version,{width,ledger:0,writeMs:0});
      await page.waitForFunction(()=>!document.getElementById('entry').hidden && !document.querySelector('#entry button[type=submit]').disabled);
      await page.evaluate(async()=>{for(const i of document.images){i.loading='eager';}await Promise.all([...document.images].map(i=>i.decode()));await document.fonts.ready;});
      const rects=await page.evaluate(()=>Object.fromEntries(['.event-poster','.gallery img','#entry','#children','#parkingBoard'].map(s=>{
        const r=document.querySelector(s).getBoundingClientRect();return [s,[r.x,r.y,r.width,r.height].map(Math.round)];})));
      stats.layout.push({width,version,rects});
      if(version==='before') baseline=rects;
      else {assert.equal(rects['#children'][2],baseline['#children'][2]);assert.equal(rects['.gallery img'][2],baseline['.gallery img'][2]);}
      captures[version]=(await page.screenshot({fullPage:true})).toString('base64');await ctx.close();
    }
    const page=await browser.newPage();
    const png=await page.evaluate(async({captures,width})=>{
      const imgs=await Promise.all(Object.values(captures).map(async src=>{const i=new Image();i.src='data:image/png;base64,'+src;await i.decode();return i;}));
      const canvas=document.createElement('canvas');canvas.width=width*2+16;canvas.height=Math.max(...imgs.map(i=>i.height))+48;
      const c=canvas.getContext('2d');c.fillStyle='#f1efe9';c.fillRect(0,0,canvas.width,canvas.height);
      c.fillStyle='#181619';c.font='bold 18px sans-serif';c.fillText('変更前　'+width+' px',10,30);c.fillText('変更後　'+width+' px',width+26,30);
      c.drawImage(imgs[0],0,48);c.drawImage(imgs[1],width+16,48);return canvas.toDataURL().split(',')[1];
    },{captures,width});
    await writeFile(path.join(out,'申込画面比較-'+width+'px.png'),Buffer.from(png,'base64'));await page.close();
  }
  await writeFile(path.join(out,'browser-results.json'),JSON.stringify(stats,null,2));console.log(JSON.stringify(stats));
}finally{await browser.close();server.closeAllConnections();server.close();}
