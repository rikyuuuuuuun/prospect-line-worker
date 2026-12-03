import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {Window} from 'happy-dom';

const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const script=html.match(/<script>\s*('use strict';[\s\S]+?)<\/script>/)[1];
const code='a'.repeat(32);
const venueQuery='&v=bdbbe49665b70c98';
const input={phone:'09000000000',school:'見本小学校',children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',gender:'女',ticket:'arena'}],
  extra:{arena:0,festival:1},parking:true};
function fixture({resume=false,failConfirm=false,context='utou',query='',form={},receiptResult,init=async()=>{},
    beforeForm,readParking,beforeState,onOrder,onState,at=Date.parse('2026-12-03T12:00:00+09:00'),
    userId='fixture',localStore,tabStore,testMode=true,loggedIn=true,hangInit=false,
    permission='granted',background=false,onVenueChat,onSend}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027'+(testMode?'&rehearsal=test':'')+query});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(),delivered=Promise.withResolvers(),calls=[],messages=[],parkingCalls=[],sessions=[];
  let receiptCheck,accepted=false,activeCode,logins=0;
  const later=[],opened=[],prepared=[];
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,ticketFees:{arena:5000,festival:5000,none:4000},
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{}),...form};
  const liff={init,isLoggedIn:()=>loggedIn,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:userId}),
    getContext:()=>{if(context==='unavailable')throw Error('context unavailable');return {type:context};},
    isInClient:()=>context!=='external',login(){logins++;},logout(){},
    permission:{query:async scope=>({state:scope==='chat_message.write'?permission:'denied'})},
    sendMessages:async m=>{messages.push(m);return onSend?.(m);}};
  const reply=(data,status=data.ok?200:400)=>({ok:status<400,status,json:async()=>data});
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1);
    if(action==='time')return reply({now:at},200);
    const body=JSON.parse(opts.body);
    if(action==='prepare-order'){
      prepared.push(body);
      return reply(background?{ok:true,code:body.code,until:at+900000}:{ok:true,available:false});
    }
    if(action==='session'){
      sessions.push(body);return reply({ok:true,identityProof:{payload:'proof',signature:'signature'},expiresAt:at+21600000});
    }
    if(action==='parking'){
      parkingCalls.push(body);
      return reply(readParking?await readParking(parkingCalls.length):{ok:true,checkedAt:at,parkingAvailability:{state:'available',capacity:180,remaining:25}});
    }
    calls.push([action,body]);
    if(action==='venue-chat' && onVenueChat) return onVenueChat(body,reply);
    if(action==='state'){
      if(beforeState) await beforeState();
      if(onState) return onState(body,calls,reply);
      const known=Boolean(accepted || resume || form.receipt || form.resumeDraft || form.pendingVenueOrder);
      return reply({ok:true,state:accepted ? (receiptResult?.ok?'confirmed':'pending') : form.receipt?'confirmed':'missing',
        hasHistory:known,code:body.code||activeCode});
    }
    if(action==='form'){if(beforeForm) await beforeForm();return reply(result);}
    if(action==='order'){
      if(onOrder) return onOrder(body,reply);
      if(failConfirm) return reply({ok:false,message:'fes_input'},400);
      if(!resume) await draft.promise;
      activeCode=body.code;accepted=true;return reply({ok:true,state:'pending',code:body.code});
    }
    return reply(receiptResult||{ok:false,message:'fes_no_receipt'});
  };
  const c={document:dom.document,location:{href:dom.location.href,search:dom.location.search,reload(){},assign:h=>opened.push(h)},localStorage:localStore||dom.localStorage,sessionStorage:tabStore||dom.sessionStorage,
    addEventListener:dom.addEventListener.bind(dom),liff,fetch,URL,URLSearchParams,AbortController,TextEncoder,crypto:globalThis.crypto,Date,clearTimeout,performance,
    setTimeout(fn,ms){
      if([2000,4000,8000,15000].includes(ms)){receiptCheck=fn;return 0;}
      if(ms===10000){if(hangInit) return setTimeout(fn,0);return 0;}
      if(ms===12000 || ms===6000) return 0;
      if(ms===500)return setTimeout(fn,500);
      if(ms>=60000)return 0;
      if(ms===14000 || ms>60000) return 0;
      if(ms>0 && ms<=1000 && at<Date.parse('2026-12-20T12:00:00+09:00') && !testMode){later.push(fn);return 0;}
      return setTimeout(fn,0);
    },
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);
  vm.runInContext(script.replace('__FES_BOOT__',JSON.stringify({now:at,test:testMode,version:2})),c);
  return {get,calls,parkingCalls,sessions,messages,opened,prepared,draft,delivered,run:code=>vm.runInContext(code,c),dom,checkTimer:()=>receiptCheck(),
    logins:()=>logins,localStore:c.localStorage,tabStore:c.sessionStorage};
}

function submitReviewed(f) {
  f.get('confirm').click();
  return f.get('parkingSubmit').onclick();
}
test('下書きと駐車場確認では送信せず、最後のボタンで同じ申込番号のLINE合図と受付処理が始まる',async()=>{
  const f=fixture({background:true,query:venueQuery});
  await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});
  await f.run('replyDraft.ready');
  const [staged]=f.prepared;
  const dialog=f.get('parkingDialog');
  f.get('confirm').click();f.get('parkingBack').click();
  assert.equal(dialog.open,false);assert.equal(f.messages.length,0);
  assert.equal(f.calls.some(([a])=>a==='order'),false);
  f.get('confirm').click();
  const submission=f.get('parkingSubmit').onclick();
  assert.equal(f.messages.length,1);
  assert.equal(f.messages[0][0].text,'グランドフェステストに申し込みました');
  assert.match(staged.editor,/^[a-f0-9]{32}$/);assert.equal(staged.revision,1);
  assert.doesNotMatch(f.messages[0][0].text,/見本|09000000000/);
  f.dom.dispatchEvent(new f.dom.Event('pagehide'));
  f.draft.resolve({ok:true});await submission;
  assert.equal(f.calls.find(([a])=>a==='order')[1].code,staged.code);
  assert.match(f.get('submittedInfo').textContent,/画面を閉じても大丈夫/);
  f.checkTimer();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.messages.length,1);
});
test('兄弟を追加しても学校欄はなく、先頭の子を削除しても家族の入力を引き継ぐ',async()=>{
  const f=fixture();await f.run('load()');
  const children=f.get('children');
  assert.deepEqual(Array.from(children.querySelector('[name=ticket]').options,o=>o.text).slice(1),
    ['タオル付き・A アリーナ　5,000円','タオル付き・B フェスティバル　5,000円','タオルなし　4,000円']);
  const phone=f.get('contactPhone');phone.value='０９０－００００－００００';
  f.get('add').click();f.get('add').click();
  const boxes=Array.from(children.children);
  assert.equal(children.querySelectorAll('#school').length,0);
  assert.equal(children.querySelectorAll('input[type=checkbox]').length,0);
  boxes[1].querySelector('[name=child]').value='見本 空';
  boxes[0].querySelector('.remove').click();
  assert.equal(children.querySelectorAll('input[type=tel]').length,1);assert.equal(phone.closest('.child'),boxes[1]);
  assert.equal(phone.parentElement.previousElementSibling.querySelector('select').name,'ticket');
  assert.equal(f.run('order()').phone,input.phone);
  assert.equal('school' in f.run('order()'),false);
  assert.equal(f.run('order()').children[0].name,'見本 空');
  assert.equal(f.run('order()').children.some(c=>'school' in c),false);
});
test('会場別URLから本人確認して二重タップを防ぎ、開いたトークには送信しない',async()=>{
  const f=fixture({query:'&v=bdbbe49665b70c98'});await f.run('load()');
  for(const id of ['switchEntry','forwardedReview','useSchool'])assert.equal(f.get(id),null);
  f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});
  assert.deepEqual(f.calls.map(c=>c[0]),['state']);
  assert.doesNotMatch(f.get('review').textContent,/円/);
  const done=submitReviewed(f);await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,true);f.draft.resolve({ok:true,confirmationCode:code});await done;
  assert.deepEqual(f.calls.map(c=>c[0]),['state','order']);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[1].venueLink,'bdbbe49665b70c98');assert.equal(f.calls.at(-1)[1].order.school,undefined);
  assert.equal(f.get('submitted').hidden,false);
  await f.get('checkReceipt').onclick();assert.match(f.get('checkResult').textContent,/まだ発行/);
  await f.run('load()');assert.equal(f.get('submitted').hidden,false);
});

test('参加券1枚と受取タオルを分け、券付き・追加の合計だけを受取枚数に表示する',async()=>{
  const f=fixture();await f.run('load()');
  for(const [ticket,arena,festival,included,extra] of [['arena',1,0,1,1],['none',0,0,0,0],['festival',0,0,1,0],['none',10,10,0,20]]) {
    const order=structuredClone(input);order.children[0].ticket=ticket;order.extra={arena,festival};
    f.run('renderOrderReview('+JSON.stringify(order)+')');
    assert.equal(f.get('reviewTickets').textContent,'参加券 1枚');
    assert.ok(f.get('reviewTickets').closest('.review-participants'));
    assert.equal(f.get('reviewTowelTotal').textContent,'合計'+(included+extra)+'枚');
    assert.equal(f.get('reviewTowelBreakdown').hidden,included+extra===0);
    assert.equal(f.get('reviewIncluded').textContent,'参加券に含まれる'+included+'枚');
    assert.equal(f.get('reviewExtra').textContent,'追加購入'+extra+'枚');
  }
});
test('性別が未入力の旧下書きは、名前と券種を復元して性別の選択から再開する',async()=>{
  const oldInput=structuredClone(input);delete oldInput.children[0].gender;
  const f=fixture({form:{resumeDraft:{order:oldInput,confirmationCode:code,remainingMs:180000}}});
  await f.run('load()');
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('review').hidden,true);
  const original=f.run('order()').children[0];
  assert.equal(original.gender,'');assert.equal(original.ticket,'arena');assert.equal(original.name,'見本 花');
  assert.match(f.get('status').textContent,/性別を選んで/);assert.deepEqual(f.calls.map(c=>c[0]),['state','form']);
});
test('以前のテスト入力を本人の確認画面に復元し、編集せずに同じ照合番号を送れる',async()=>{
  const f=fixture({resume:true,context:'external'});await f.run('load()');
  assert.equal(f.get('review').hidden,false);assert.match(f.get('summary').textContent,/見本 花/);
  assert.equal(f.get('school'),null);assert.equal(f.get('festival').value,'1');
  assert.equal(f.calls.find(c=>c[0]==='form')[1].resumeDraft,true);assert.equal(f.messages.length,0);
  f.delivered.resolve();await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,false);assert.deepEqual(f.calls.map(c=>c[0]),['state','form','order']);assert.equal(f.calls.at(-1)[1].code,code);
});
test('以前の公式トーク専用下書きは入力を引き継ぎ、新しい受付経路で送る',async()=>{
  const f=fixture({form:{pendingVenueOrder:{...input,venueOnly:true},confirmationState:'pending'}});
  f.run('rememberSent('+JSON.stringify({code,at:Date.now(),scoped:true,venueOnly:true})+')');await f.run('load()');
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school'),null);
  f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});await submitReviewed(f);
  assert.equal(f.calls.at(-1)[0],'order');assert.equal(f.messages.length,0);
});
test('キューが受理できない場合は完了表示せず再試行できる',async()=>{
  const f=fixture({resume:true,failConfirm:true,context:'external'});await f.run('load()');await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);assert.equal(f.messages.length,0);
});
for(const context of ['utou','group','room','external','unavailable']) test(context+'で転送リンクから本人が申し込み、元のトークには投稿しない',async()=>{
  const f=fixture({resume:true,context});await f.run('load()');
  assert.equal(f.get('school'),null);
  assert.equal(f.get('review').hidden,false);
  await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[0],'order');
});

test('会場からの確定を自動照会し、処理中は転送と断定せず、確定時だけ控えを表示する',async()=>{
  for(const confirmed of [false,true]){
    const f=fixture({receiptResult:confirmed?{ok:true,receipt:{id:'TEST-GF27-001'},history:[]}:undefined});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});f.delivered.resolve();
    await submitReviewed(f);f.checkTimer();await new Promise(resolve=>setImmediate(resolve));
    if(confirmed) await f.get('checkReceipt').onclick();
    assert.equal(f.calls.at(-1)[0],confirmed?'receipt':'state');assert.equal(f.calls.at(-1)[1].code,f.calls.find(c=>c[0]==='order')[1].code);
    assert.equal(f.get('saved').hidden,!confirmed);assert.equal(f.get('submitted').hidden,confirmed);
    assert.equal(f.get('entry').hidden,true);assert.equal(f.messages.length,0);
  }
});

function receiptClock(f) {
  f.run(`window.ms=0;window.tasks=new Map();window.timerId=0;
    const epoch=Date.now();Date=class extends Date{static now(){return epoch+ms;}};
    setTimeout=(fn,delay)=>{const id=++timerId;tasks.set(id,{fn,at:ms+delay});return id;};
    clearTimeout=id=>tasks.delete(id);
    Math.random=()=>0.5;
    window.nextTask=()=>{const [id,task]=[...tasks].sort((a,b)=>a[1].at-b[1].at)[0];
      tasks.delete(id);ms=task.at;task.fn();};`);
  return {async next(){f.run('nextTask()');await new Promise(resolve=>setImmediate(resolve));},
    delay:()=>f.run('Math.min(...[...tasks.values()].map(t=>t.at))-ms'),
    count:()=>f.run('tasks.size')};
}
test('受付番号の自動照会は最初の4回と以降30秒。10分で止まり、手動ボタンで再開できる',async()=>{
  const f=fixture();await f.run('load()');const clock=receiptClock(f);
  f.run('showSubmitted({code:"'+code+'",at:Date.now()})');
  for(const delay of [2000,4000,8000,15000,30000,30000]){
    assert.equal(clock.count(),1);assert.equal(clock.delay(),delay);await clock.next();
  }
  while(clock.count()){assert.ok(f.run('ms')<600000);await clock.next();}
  assert.equal(f.run('ms'),600000);f.run('ms++');const count=f.calls.length;
  f.dom.dispatchEvent(new f.dom.Event('pageshow'));await new Promise(resolve=>setImmediate(resolve));
  await f.get('checkReceipt').onclick();assert.equal(f.calls.length,count+1);
  assert.equal(clock.count(),0);
});
test('非表示中は照会を休み、復帰時はすぐ重複なく状態確認。確定番号を先に出し、明細は0〜30秒分散',async()=>{
  for(const manual of [false,true]){
    const receipt={id:'TEST-GF27-001'};
    const f=fixture({receiptResult:{ok:true,receipt,history:[receipt]},
      onState:(body,_,reply)=>reply(body.code?{ok:true,state:'confirmed',code:body.code,id:receipt.id}:{ok:true,state:'missing'})});
    await f.run('load()');const clock=receiptClock(f);
    f.run('showSubmitted({code:"'+code+'",at:Date.now()})');
    const hidden=value=>{Object.defineProperty(f.dom.document,'hidden',{configurable:true,value});
      f.dom.document.dispatchEvent(new f.dom.Event('visibilitychange'));};
    hidden(true);assert.equal(clock.count(),0);
    f.dom.dispatchEvent(new f.dom.Event('pageshow'));assert.equal(f.calls.length,1);
    hidden(false);f.dom.dispatchEvent(new f.dom.Event('pageshow'));await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.filter(([a])=>a==='state').length,2);assert.equal(clock.count(),1);
    assert.equal(clock.delay(),15000);assert.match(f.get('checkResult').textContent,/TEST-GF27-001/);
    assert.equal(f.calls.some(([a])=>a==='receipt'),false);
    if(manual) await f.get('checkReceipt').onclick();else await clock.next();
    assert.equal(f.run('ms'),manual?0:15000);assert.equal(f.calls.filter(([a])=>a==='receipt').length,1);
    assert.equal(clock.count(),0);assert.equal(f.get('saved').hidden,false);
  }
});

test('確定後は自動送信済みと案内せず、受付番号ごとの受取と公式トークでのキーワード送信を案内する',async()=>{
  const f=fixture();await f.run('load()');
  assert.equal(f.calls[0][0],'state');assert.equal(f.calls[0][1].user,'fixture');
  const receipt={id:'TEST-GF27-001',canReceiveInVenue:true};
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'accepted'})+')');
  assert.equal(f.get('saved').hidden,false);
  assert.match(f.get('saved').textContent,/受付番号 TEST-GF27-001/);
  assert.doesNotMatch(f.get('saved').textContent,/届かな|控えを残しました|トークで申込控えをご確認/);
  assert.equal(f.get('saved').querySelector('a'),null);
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'pending'})+')');
  assert.match(f.get('saved').textContent,/入力欄のキーワードを送信/);
  assert.equal(f.get('saved').querySelector('button.primary').textContent,'会場の公式LINEで控えを受け取る');
  assert.equal(f.get('backToChat').className,'secondary');
  assert.equal(f.messages.length,0);
});

test('過去の控えから別のお子さまだけを申し込み、確定待ちの間は前の受付番号を流用しない',async()=>{
  const receipt={id:'TEST-GF27-001',school:input.school,children:input.children,parking:'確保',parkingLabel:'1台確保',
    sections:[{title:'参加券',value:'1枚',lines:['見本 花　タオル付き']}]};
  const form={receipt,contactPhone:input.phone,history:[receipt],delivery:'accepted'};
  const f=fixture({context:'external',form});await f.run('load()');
  assert.match(f.get('history').textContent,/見本 花.*受付番号 TEST-GF27-001/);
  assert.equal(f.get('addOrder').hidden,false);await f.get('addOrder').onclick();
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school'),null);assert.equal(f.get('contactPhone').value,input.phone);
  assert.equal(f.get('children').querySelector('[name=child]').value,'');assert.equal(f.get('festival').value,'0');
  assert.equal(f.get('parking').disabled,true);await f.get('parkingUpdate').onclick();
  assert.equal(f.get('entry').hidden,false);f.get('backToHistory').onclick();
  assert.equal(f.get('saved').hidden,false);await f.get('addOrder').onclick();
  f.get('children').querySelector('[name=child]').value='見本 空';f.get('children').querySelector('[name=ticket]').value='none';
  f.get('entry').onsubmit({preventDefault(){}});
  assert.equal(f.calls.some(c=>c[0]==='order'),false);
  f.draft.resolve({ok:true});await submitReviewed(f);
  const body=f.calls.at(-1)[1];assert.equal(body.additional,true);assert.equal(body.order.children.length,1);
  assert.equal(body.order.children[0].name,'見本 空');
  await f.get('checkReceipt').onclick();assert.equal(f.calls.at(-1)[1].code,body.code);
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('saved').hidden,true);
  const closed=fixture({form:{...form,window:{state:'closed'}}});await closed.run('load()');
  assert.equal(closed.get('addOrder').hidden,true);assert.match(closed.get('history').textContent,/TEST-GF27-001/);
});

test('送信前の駐車確認で取り消して選び直せる。最初のクリックでは申込を送らない',async()=>{
  const f=fixture();await f.run('load()');
  f.run('restoreInputs('+JSON.stringify({...input,parking:false})+')');
  f.get('entry').onsubmit({preventDefault(){}});
  f.get('confirm').click();
  assert.equal(f.get('parkingDialog').open,true);
  assert.match(f.get('parkingQuestion').textContent,/希望しない/);
  assert.equal(f.calls.some(c=>c[0]==='order'),false);
  f.get('parkingBack').click();
  assert.equal(f.get('review').hidden,false);
  f.get('edit').click();
  assert.equal(f.get('entry').hidden,false);
  f.get('parking').checked=true;
  f.get('entry').onsubmit({preventDefault(){}});
  f.get('confirm').click();
  assert.match(f.get('parkingQuestion').textContent,/1台希望/);
  assert.equal(f.calls.some(c=>c[0]==='order'),false);
  f.draft.resolve({ok:true});await f.get('parkingSubmit').onclick();
  assert.equal(f.calls.filter(c=>c[0]==='order').length,1);assert.equal(f.calls.at(-1)[1].order.parking,true);
});

test('台帳・LINEの本人確認を待たず駐車台数を表示し、空き更新では履歴を取り直さない',async()=>{
  const identity=Promise.withResolvers();
  const f=fixture({init:()=>identity.promise});
  const opening=f.run('load()');
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(f.get('parkingDetail').textContent,/残り 25台/);
  assert.equal(f.get('entry').querySelector('[type=submit]').disabled,true);
  assert.deepEqual(f.parkingCalls,[{clientVersion:2,rehearsalInvite:'test',allowRecent:true}]);
  await f.get('parkingUpdate').onclick();
  assert.deepEqual(f.parkingCalls[1],{clientVersion:2,rehearsalInvite:'test',allowRecent:false});
  assert.equal(f.calls.length,0);identity.resolve();await opening;
  assert.match(f.get('parkingDetail').textContent,/残り 25台/);
  assert.deepEqual(f.calls.map(c=>c[0]),['state']);
});

test('時間が経った台数は前回の結果として先に表示し、再集計で満車へ切り替える',async()=>{
  const live=Promise.withResolvers();
  const f=fixture({readParking:n=>n===1 ? {ok:true,checkedAt:Date.now()-7200000,refreshNeeded:true,
    parkingAvailability:{state:'available',remaining:2,capacity:180}} : live.promise});
  await f.run('load()');
  assert.equal(f.get('parkingTitle').textContent,'前回の確認結果');
  assert.match(f.get('parkingDetail').textContent,/残り 2台/);
  assert.match(f.get('parkingHelp').textContent,/最新/);
  live.resolve({ok:true,checkedAt:Date.now(),parkingAvailability:{state:'full',remaining:0,capacity:180}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.get('parkingTitle').textContent,'満車');
  assert.equal(f.get('parkingUpdate').disabled,false);
});

test('LINEと台帳の応答前に入力でき、古い下書きが届いても入力中の内容を保持する',async()=>{
  const identity=Promise.withResolvers(), ledger=Promise.withResolvers();
  let initializations=0;
  const f=fixture({resume:true,init:()=>{initializations++;return identity.promise;},beforeState:()=>ledger.promise});
  const loading=f.run('load()');
  assert.equal(f.get('entry').hidden,false);
  const button=f.get('entry').querySelector('[type=submit]');
  assert.equal(button.disabled,true);
  const name=f.get('children').querySelector('[name=child]');
  name.value='入力中';name.dispatchEvent(new f.dom.Event('input',{bubbles:true}));
  await f.run('load()');assert.equal(initializations,1);assert.equal(f.calls.length,0);
  identity.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.calls.map(c=>c[0]),['state']);assert.equal(button.disabled,true);
  f.get('entry').onsubmit({preventDefault(){}});assert.equal(f.calls.length,1);
  ledger.resolve();await loading;
  assert.equal(f.get('entry').hidden,false);assert.equal(name.value,'入力中');assert.equal(button.disabled,false);
  assert.equal(f.get('review').hidden,true);assert.equal(f.get('parkingUpdate').disabled,false);
});
test('LINE接続の失敗後に、入力中の名前を残して接続を再試行できる',async()=>{
  let attempts=0;
  const f=fixture({init:async()=>{if(++attempts===1)throw new Error('offline');}});
  await f.run('load()');
  const name=f.get('children').querySelector('[name=child]');name.value='再試行';
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('reload').hidden,false);
  assert.equal(f.get('entry').querySelector('[type=submit]').disabled,true);
  await f.get('reload').onclick();
  assert.equal(attempts,2);assert.equal(name.value,'再試行');assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
});

const opens=Date.parse('2026-12-20T12:00:00+09:00');
test('C D 保護者の開始前はLINEを待たず時計を描き、未ログインでも移動しない。初期化の打切り後は再試行できる',async()=>{
  const line=Promise.withResolvers();
  const f=fixture({testMode:false,query:'&rehearsal=forged',at:opens-8000,loggedIn:false,init:()=>line.promise});
  const waiting=f.run('load()');
  assert.equal(f.get('waiting').hidden,false);assert.equal(f.get('entry').hidden,true);
  assert.match(f.get('remaining').textContent,/秒/);line.resolve();await waiting;
  assert.equal(f.logins(),0);assert.equal(f.parkingCalls.length,0);
  const open=fixture({testMode:false,at:opens+100,hangInit:true,init:()=>new Promise(()=>{})});
  const connecting=open.run('load()');assert.equal(open.get('entry').hidden,false);await connecting;
  assert.equal(open.get('reload').hidden,false);assert.equal(open.get('entry').querySelector('[type=submit]').disabled,true);
});
test('E 最初の状態照会の503だけを再試行し、初回家庭は台帳を読まない',async()=>{
  let calls=0;
  const f=fixture({testMode:false,at:opens+1000,onState:(_,__,reply)=>
    ++calls===1 ? reply({ok:false,message:'fes_busy'},503) : reply({ok:true,state:'missing',hasHistory:false})});
  await f.run('load()');assert.equal(calls,2);assert.equal(f.sessions.length,1);
  assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
  assert.ok(f.calls.every(([action,body])=>action==='state' && !('idToken' in body)));
  assert.equal('rehearsalInvite' in f.parkingCalls[0],false);
});
test('F 再読み込みで同じ利用者のみの入力を復元し、障害のある保存場所でも受付する',async()=>{
  const f=fixture();await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+');noteEdit();saveInput()');
  const stored={localStore:f.localStore,tabStore:f.tabStore};
  const same=fixture(stored),other=fixture({...stored,userId:'someone-else'});
  await same.run('load()');await other.run('load()');
  assert.equal(same.get('children').querySelector('[name=child]').value,input.children[0].name);
  assert.equal(other.get('children').querySelector('[name=child]').value,'');
  const blocked=new Proxy({},{get(){throw Error('storage blocked');}});
  const privateWindow=fixture({localStore:blocked,tabStore:blocked});await privateWindow.run('load()');
  privateWindow.run('restoreInputs('+JSON.stringify(input)+')');privateWindow.get('entry').onsubmit({preventDefault(){}});
  privateWindow.draft.resolve();await submitReviewed(privateWindow);
  assert.equal(privateWindow.get('submitted').hidden,false);
});
test('G2 H I 確認と編集を3往復しても送信せず、最終確定後の503は同じ番号で再試行する',async()=>{
  const codes=[],first=Promise.withResolvers();
  const f=fixture({onOrder:async(body,reply)=>{
    codes.push(body.code);
    if(codes.length===1){await first.promise;return reply({ok:false,message:'fes_busy'},503);}
    return reply({ok:true,state:'pending',code:body.code});
  }});await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  for(let i=0;i<3;i++){f.get('entry').onsubmit({preventDefault(){}});f.get('edit').click();}
  f.get('entry').onsubmit({preventDefault(){}});assert.equal(codes.length,0);
  const done=submitReviewed(f);
  assert.equal(f.get('confirm').getAttribute('aria-busy'),'true');
  while(!codes.length) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.run('readSent().code'),codes[0]);await submitReviewed(f);first.resolve();await done;
  assert.equal(codes.length,2);assert.equal(codes[0],codes[1]);assert.match(codes[0],/^[0-9a-f]{32}$/);
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('confirm').hasAttribute('aria-busy'),false);
  assert.deepEqual(f.calls.map(c=>c[0]),['state','order','order']);
});
test('受付直後の応答消失で画面を開き直すと受付済みの照合番号を追跡し、追加送信しない',async()=>{
  const sent=new Map(),lost=Promise.withResolvers();
  const server={onOrder:async(body,reply)=>{sent.set(body.code,body.order);await lost.promise;return reply({ok:true,code:body.code,state:'pending'});},
    onState:(b,_,reply)=>reply({ok:true,state:sent.has(b.code)?'pending':'missing',code:b.code,hasHistory:false})};
  const first=fixture(server);await first.run('load()');first.run('restoreInputs('+JSON.stringify(input)+')');
  first.get('entry').onsubmit({preventDefault(){}});const flight=submitReviewed(first);
  while(!sent.size) await new Promise(resolve=>setImmediate(resolve));
  const restored=fixture({...server,tabStore:first.tabStore,localStore:first.localStore});
  await restored.run('load()');assert.equal(restored.get('submitted').hidden,false);
  assert.equal(sent.size,1);assert.deepEqual(restored.calls.map(c=>c[0]),['state']);
  assert.equal(restored.run('sentConfirmation.code'),[...sent.keys()][0]);lost.resolve();await flight;
});

test('旧GASが別の送信番号を返したらその番号を追跡し、受付直後に入力の個人情報を消す',async()=>{
  const actual='b'.repeat(32);
  const f=fixture({onOrder:(body,reply)=>reply({ok:true,state:'pending',legacy:true,code:actual})});
  await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+');noteEdit();saveInput()');
  assert.equal(f.run("storage('localStorage',ownDraft()).input.children[0].name"),input.children[0].name);
  f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
  assert.equal(f.run('readSent().code'),actual);
  assert.equal(f.run("storage('localStorage',ownDraft())"),null);assert.equal(f.run("storage('sessionStorage',ownDraft())"),null);
  assert.equal(f.get('children').childElementCount,0);assert.equal(f.get('reviewPhone').textContent,'');
  await f.get('checkReceipt').onclick();assert.equal(f.calls.at(-1)[1].code,actual);
});

test('SDKの読込を1・2・4秒で3回再試行し、失敗後は手動で取り直せる',async()=>{
  const f=fixture();f.run(`window.oldSdk=window.liff;window.liff=undefined;window.attempts=0;
    document.head.appendChild=node=>{Promise.resolve().then(()=>{
      if(++window.attempts<=4)node.onerror();else {window.liff=window.oldSdk;node.onload();}
    });};`);
  await f.run('load()');assert.equal(f.run('attempts'),4);assert.equal(f.get('reload').hidden,false);
  await f.get('reload').onclick();assert.equal(f.run('attempts'),5);assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
});

test('別の端末で受付済みだった旧申込は返信された本人の受付番号だけを使い、兄弟の追加へ進める',async()=>{
  const receipt={id:'TEST-GF27-010',children:input.children,sections:[],parking:'希望なし'};
  const f=fixture({form:{receipt,history:[receipt]},
    onState:(_,__,reply)=>reply({ok:true,state:'missing',legacy:true,hasHistory:false}),
    onOrder:(b,reply)=>reply({ok:true,state:'confirmed',legacy:true,id:receipt.id,code:b.code})});
  await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);await f.get('checkReceipt').onclick();
  assert.equal(f.get('saved').hidden,false);assert.equal(f.calls.at(-1)[0],'form');assert.equal(f.calls.at(-1)[1].code,undefined);
  assert.match(f.get('history').textContent,/TEST-GF27-010/);await f.get('addOrder').onclick();
  assert.equal(f.get('entry').hidden,false);assert.equal(f.run('additional'),true);
});
test('初期化の時間切れ後に前のPromiseが完了しても、再試行した本人確認だけを使用する',async()=>{
  const old=Promise.withResolvers();let attempts=0;
  const f=fixture({hangInit:true,init:()=>++attempts===1?old.promise:Promise.resolve()});
  await f.run('load()');assert.equal(f.get('reload').hidden,false);assert.equal(f.sessions.length,0);
  await f.get('reload').onclick();assert.equal(f.sessions.length,1);
  old.resolve();await new Promise(r=>setImmediate(r));assert.equal(f.sessions.length,1);
  assert.deepEqual(f.calls.map(c=>c[0]),['state']);
});
test('外部の自動ログインは1回。戻った後は手動で再試行できる',async()=>{
  const f=fixture({loggedIn:false,context:'external'});await f.run('load()');assert.equal(f.logins(),1);
  const returned=fixture({loggedIn:false,context:'external',tabStore:f.tabStore});
  await returned.run('load()');assert.equal(returned.logins(),0);await returned.get('reload').onclick();assert.equal(returned.logins(),1);
});
test('送信の自動再試行は最大3回、入力エラーは1回。1時間経過しても発行済みセッションで送る',async()=>{
  for(const [status,expected] of [[503,4],[400,1],[200,1]]){
    let calls=0;
    const f=fixture({onOrder:(b,reply)=>{calls++;return status===200?reply({ok:true,state:'pending',code:b.code}):reply({ok:false,message:status===503?'fes_busy':'fes_input'},status);}});
    await f.run('load()');f.run('clockOffset+=65*60000;restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
    assert.equal(calls,expected);assert.equal(f.sessions.length,1);
    assert.equal(f.get('submitted').hidden,status!==200);
  }
});

test('通信失敗後に内容を変えたら以前の番号を照会し、未受付だけ新しい番号で送る',async()=>{
  for(const oldState of ['missing','pending']){
    const codes=[],checks=[];
    const f=fixture({onOrder:(b,reply)=>{
      codes.push(b.code);
      return codes.length===1 ? reply({ok:false,message:'fes_input'},400) : reply({ok:true,state:'pending',code:b.code});
    },onState:(b,_,reply)=>{if(b.code)checks.push(b.code);return reply({ok:true,state:b.code?oldState:'missing',code:b.code,hasHistory:false});}});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
    f.get('edit').click();f.get('children').querySelector('[name=child]').value='別の子';
    f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
    assert.equal(f.get('submitted').hidden,false);assert.deepEqual(checks,[codes[0]]);
    assert.equal(new Set(codes).size,oldState==='missing'?2:1);
  }
});

function confirmedReceipt(id='TEST-GF27-001') {
  return {id,canReceiveInVenue:true,children:input.children,sections:[{title:'会場の駐車場',value:'1台確保',lines:[]}],parking:'確保',
    text:'【GRAND FES 2027　実機テスト控え】\n受付番号　'+id+'\n見本 花\n駐車場を1台確保しました。'};
}
function receiptFixture(receipts,options={}) {
  return fixture({form:{receipt:receipts[0],history:receipts},...options});
}
test('確定済み・再読込の控えは申し込み時の合図も本文も投稿しない',async()=>{
  const receipts=[confirmedReceipt('TEST-GF27-002'),confirmedReceipt()];
  const first=receiptFixture(receipts);
  for(const f of [first,receiptFixture(receipts,{localStore:first.localStore,tabStore:first.tabStore})]){
    await f.run('load()');
    for(const detail of f.get('history').querySelectorAll('details')){
      const buttons=detail.querySelectorAll('button');assert.equal(buttons.length,1);
      assert.equal(buttons[0].textContent,'会場の公式LINEで控えを受け取る');
    }
    assert.equal(f.messages.length,0);assert.equal(f.calls.some(([action])=>action==='chat-proof'),false);
  }
});
test('公式トークの指定先を検証し、同じ受付番号の無料キーワードだけを入力欄に渡す',async()=>{
  const r=confirmedReceipt('GF27-ABCD1234-12AB');
  const base='https://line.me/R/oaMessage/%40club01';
  const keyword='グランドフェス控え '+r.id;
  for(const [link,word,allowed] of [[base,keyword,true],['https://example.invalid/?next='+base,keyword,false],
    [base,'グランドフェス控え',false],[base,keyword.replace(r.id,'GF27-002'),false],[base,r.text,false]]){
    const f=receiptFixture([r],{context:'external',testMode:false,at:Date.parse('2026-12-20T12:01:00+09:00'),
      onVenueChat:(b,reply)=>reply({ok:true,url:link,keyword:word})});
    await f.run('load()');const buttons=f.get('history').querySelectorAll('button');await buttons[0].onclick();
    assert.equal(f.opened.length,allowed?1:0);assert.equal(f.messages.length,0);
    if(allowed)assert.equal(f.opened[0],base+'/?'+encodeURIComponent(keyword));
    else assert.match(f.get('history').textContent,/「グランドフェス控え GF27-ABCD1234-12AB」と送ってください。/);
  }
});
test('本番・実機テストの個人トークで最終確定から最大1行。許可なし・グループ・外部は送らない',async()=>{
  for(const [context,permission,testMode,expected] of [
    ['utou','granted',true,'グランドフェステストに申し込みました'],
    ['utou','granted',false,'グランドフェスに申し込みました'],
    ['utou','prompt',true],['utou','denied',true],['group','granted',true],
    ['room','granted',true],['external','granted',true],['unavailable','granted',true]
  ]){
    const f=fixture({context,permission,testMode,background:true,query:venueQuery,
      ...(!testMode && {at:Date.parse('2026-12-20T12:01:00+09:00')})});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft?.ready');
    f.get('confirm').click();assert.equal(f.messages.length,0);
    const submit=f.get('parkingSubmit').onclick();await f.get('parkingSubmit').onclick();f.draft.resolve();await submit;
    assert.deepEqual(f.messages.map(m=>m[0].text),expected?[expected]:[]);
    assert.equal(f.get('submitted').hidden,false);assert.equal(f.calls.some(([action])=>action==='chat-proof'),false);
  }
});
test('編集すると古い下書きを破棄し、同じページで新しい版を預ける。別の端末の編集IDは別',async()=>{
  const editors=[];
  for(let i=0;i<2;i++){
    const f=fixture({background:true,query:venueQuery});await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft.ready');
    f.get('edit').click();f.get('children').querySelector('[name=child]').value='変更後';
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft.ready');
    const [old,discard,fresh]=f.prepared;
    assert.equal(old.editor,discard.editor);assert.equal(discard.editor,fresh.editor);
    assert.deepEqual([old.revision,discard.revision,fresh.revision],[1,2,3]);
    assert.equal(discard.discard,true);assert.equal(discard.order,undefined);assert.notEqual(old.code,fresh.code);
    assert.equal(f.messages.length,0);editors.push(old.editor);
  }
  assert.notEqual(editors[0],editors[1]);
});
test('追加申込では今回の受付番号を確認し、過去の控えや別の受付番号を表示しない',async()=>{
  for(const mismatch of [false,true]){
    const old=confirmedReceipt(),current=confirmedReceipt('TEST-GF27-002');
    const f=receiptFixture([old],{receiptResult:{ok:true,receipt:mismatch?old:current,history:[old,current]},
      onOrder:(b,reply)=>reply({ok:true,state:'pending',code:b.code}),
      onState:(b,_,reply)=>reply({ok:true,state:'confirmed',hasHistory:true,id:b.code?current.id:old.id,code:b.code})});
    await f.run('load()');await f.get('addOrder').onclick();f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});f.get('confirm').click();
    assert.match(f.get('parkingQuestion').textContent,/先の申込で1台確保済み/);
    assert.deepEqual(Array.from(f.get('parkingDialog').querySelectorAll('button'),b=>b.textContent),['申し込む','前画面に戻る']);
    await f.get('parkingSubmit').onclick();await f.get('checkReceipt').onclick();
    assert.equal(f.get('saved').hidden,mismatch);
    if(!mismatch) assert.match(f.get('history').firstElementChild.firstElementChild.textContent,/TEST-GF27-002/);
    assert.equal(f.messages.length,0);
  }
});

test('SDK投稿が未応答でも保存後2秒以内に完了表示し、後着の投稿結果は今回の画面だけに反映する',async t=>{
  for(const outcome of ['success','failure','previous']){
    const sdk=Promise.withResolvers();
    const f=fixture({background:true,query:venueQuery,onSend:()=>sdk.promise});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft.ready');
    const started=performance.now();f.get('confirm').click();
    const submit=f.get('parkingSubmit').onclick();f.draft.resolve();
    let deadline;
    try {
      await Promise.race([submit,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('2秒以内に受付完了が表示されません')),2000);})]);
      const elapsed=performance.now()-started;assert.ok(elapsed<2000);
      t.diagnostic(outcome+' '+Math.round(elapsed)+'ms');
      assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,1);
      assert.doesNotMatch(f.get('submittedInfo').textContent,/控えがトークに届きます/);
      if(outcome==='previous') f.run("showSubmitted({code:'b'.repeat(32),at:Date.now()})");
      if(outcome==='failure') sdk.reject(Error('unavailable'));else sdk.resolve();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.get('submittedInfo').textContent.includes('控えがトークに届きます'),outcome==='success');
      assert.equal(f.messages.length,1);
    } finally {clearTimeout(deadline);sdk.resolve();}
  }
});

test('会場URLなしでは確認案内・自動投稿を出さず、確定後は受付ごとの会場判定に従う',async()=>{
  for(const query of ['',venueQuery,'&v=invalid']){
    const f=fixture({query,background:true});await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft?.ready');
    const known=query===venueQuery;
    assert.equal(f.get('confirmHelp').hidden,!known);
    const done=submitReviewed(f);f.draft.resolve();await done;assert.equal(f.messages.length,known?1:0);
    assert.equal(f.get('submittedInfo').textContent.includes('トークに届きます'),known);
    const receipts=[{id:'TEST-GF27-001',canReceiveInVenue:false},{id:'TEST-GF27-002',canReceiveInVenue:true},
      {id:'TEST-GF27-003'}]; // v61 response has no route flag.
    f.run('showAccepted('+JSON.stringify({history:receipts})+')');
    const details=[...f.get('history').querySelectorAll('details')];
    assert.deepEqual(details.map(d=>Boolean(d.querySelector('button'))),[false,true,known]);
    assert.ok(details.every((d,i)=>d.textContent.includes(receipts[i].id)));
    assert.equal(f.calls.some(([a])=>a==='chat-proof'),false);
  }
});

test('新画面は旧GASの既存受付番号を復元し、会場別URLから番号付きキーワードを開ける',async()=>{
  const id='TEST-GF27-008',other='TEST-GF27-009';
  const old={id,children:input.children,sections:[]},latest={...old,id:other};
  const keyword='グランドフェステスト控え '+id,url='https://line.me/R/oaMessage/%40club01';
  for(const query of [venueQuery,'']){
    const f=fixture({query,onState:(b,_,reply)=>reply(b.code?
      {ok:true,state:'confirmed',legacy:true,id,code:b.code}:{ok:true,state:'missing',legacy:true}),
      onOrder:(b,reply)=>reply({ok:true,state:'confirmed',legacy:true,id,code:b.code}),
      form:{receipt:latest,history:[latest,old]},onVenueChat:(b,reply)=>{assert.equal(b.receiptId,id);return reply({ok:true,url,keyword});}});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);await f.get('checkReceipt').onclick();
    const detail=f.get('history').firstElementChild;assert.ok(detail.open);
    assert.match(detail.querySelector('summary').textContent,/TEST-GF27-008/);
    assert.equal(f.calls.at(-1)[0],'form');assert.equal(f.calls.at(-1)[1].code,undefined);
    const open=detail.querySelector('button');assert.equal(Boolean(open),Boolean(query));
    if(open){await open.onclick();assert.deepEqual(f.opened,[url+'/?'+encodeURIComponent(keyword)]);}
    assert.equal(f.messages.length,0);await f.get('addOrder').onclick();assert.equal(f.run('ready'),true);
  }
});
