import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {Window} from 'happy-dom';

const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const script=html.match(/<script>\s*('use strict';[\s\S]+?)<\/script>/)[1];
const code='a'.repeat(32);
const input={phone:'09000000000',school:'見本小学校',children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',gender:'女',ticket:'arena'}],
  extra:{arena:0,festival:1},parking:true};
function fixture({resume=false,failChat=false,failConfirm=false,context='utou',permission='granted',query='',form={},receiptResult,init=async()=>{},beforeForm,readParking}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027&rehearsal=test'+query});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(), delivered=Promise.withResolvers(), calls=[], messages=[], parkingCalls=[];
  let receiptCheck;
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,ticketFees:{arena:5000,festival:5000,none:4000},
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{}),...form};
  const liff={init,isLoggedIn:()=>true,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:'fixture'}),
    getContext:()=>{if(context==='unavailable')throw Error('context unavailable');return {type:context};},
    isInClient:()=>context!=='external',permission:{query:async()=>({state:permission})},
    sendMessages:async m=>{messages.push(m); if(failChat)throw Error('LINE unavailable');return delivered.promise;}};
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1);
    if(action==='parking') {
      parkingCalls.push(JSON.parse(opts.body));
      if(readParking) return {ok:true,json:()=>readParking(parkingCalls.length)};
      return {ok:true,json:async()=>({ok:true,checkedAt:Date.now(),parkingAvailability:{state:'available',capacity:180,remaining:25}})};
    }
    calls.push([action,JSON.parse(opts.body)]);
    if(action==='form' && beforeForm)await beforeForm();
    const data=action==='form'?result:action==='submit'?await draft.promise:action==='confirm'?
      {ok:!failConfirm,queued:!failConfirm,message:'fes_unavailable'}:receiptResult || {ok:false,message:'fes_no_receipt'};
    return {ok:data.ok,json:async()=>data};
  };
  const c={document:dom.document,location:dom.location,localStorage:dom.localStorage,sessionStorage:dom.sessionStorage,addEventListener:()=>{},
    liff,fetch,URLSearchParams,AbortSignal,AbortController,Date,clearTimeout,performance,
    setTimeout(fn,ms){if([2500,7500,10000].includes(ms)){receiptCheck=fn;return 0;}return setTimeout(fn,ms);},
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);vm.runInContext(script,c);
  return {get,calls,parkingCalls,messages,draft,delivered,run:code=>vm.runInContext(code,c),dom,checkTimer:()=>receiptCheck()};
}

function submitReviewed(f) {
  f.get('confirm').click();
  return f.get('parkingSubmit').onclick();
}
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
  assert.equal(f.calls.at(-1)[1].venueLink,'bdbbe49665b70c98');
  assert.equal(f.calls.at(-1)[1].order.school,undefined);
  assert.doesNotMatch(f.get('review').textContent,/円/);
  const done=submitReviewed(f);await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,true);f.draft.resolve({ok:true,confirmationCode:code});await done;
  assert.deepEqual(f.calls.map(c=>c[0]),['form','submit','confirm']);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[1].expectVenueChat,false);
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
  assert.match(f.get('status').textContent,/性別を選んで/);assert.equal(f.calls.length,1);
});
test('以前のテスト入力を本人の確認画面に復元し、編集せずに同じ照合番号を送れる',async()=>{
  const f=fixture({resume:true,context:'external'});await f.run('load()');
  assert.equal(f.get('review').hidden,false);assert.match(f.get('summary').textContent,/見本 花/);
  assert.equal(f.get('school'),null);assert.equal(f.get('festival').value,'1');
  assert.equal(f.calls[0][1].resumeDraft,true);assert.equal(f.messages.length,0);
  f.delivered.resolve();await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,false);assert.deepEqual(f.calls.map(c=>c[0]),['form','confirm']);
});
test('以前の公式トーク専用下書きは入力を引き継ぎ、新しい受付経路で送る',async()=>{
  const f=fixture({form:{pendingVenueOrder:{...input,venueOnly:true},confirmationState:'pending'}});
  f.run('rememberSent('+JSON.stringify({code,at:Date.now(),scoped:true,venueOnly:true})+')');await f.run('load()');
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school'),null);
  f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});await submitReviewed(f);
  assert.equal(f.calls.at(-1)[1].expectVenueChat,false);assert.equal(f.messages.length,0);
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
  assert.equal(f.calls.at(-1)[1].expectVenueChat,false);
});

test('会場からの確定を自動照会し、処理中は転送と断定せず、確定時だけ控えを表示する',async()=>{
  for(const confirmed of [false,true]){
    const f=fixture({receiptResult:confirmed?{ok:true,receipt:{id:'TEST-GF27-001'},history:[]}:undefined});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});f.delivered.resolve();
    await submitReviewed(f);f.checkTimer();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.at(-1)[0],'receipt');assert.equal(f.calls.at(-1)[1].code,code);
    assert.equal(f.get('saved').hidden,!confirmed);assert.equal(f.get('submitted').hidden,confirmed);
    assert.equal(f.get('entry').hidden,true);assert.equal(f.messages.length,0);
  }
});

test('受付済み画面は本人の公式LINEで使える受取キーワードを案内する',async()=>{
  const f=fixture();await f.run('load()');
  assert.equal(f.calls[0][1].statusOnly,true);
  const receipt={id:'TEST-GF27-001'};
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'accepted'})+')');
  assert.equal(f.get('saved').hidden,false);
  assert.match(f.get('delivery').textContent,/トークで申込控えをご確認/);
  assert.doesNotMatch(f.get('saved').textContent,/TEST-GF27-001|リンク|タオル|駐車場/);
  assert.equal(f.get('saved').querySelector('a'),null);
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'pending'})+')');
  assert.match(f.get('saved').textContent,/グランドフェステスト控え/);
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
  const body=f.calls.at(-1)[1];assert.equal(body.additional,true);assert.equal(body.order.children.length,1);
  assert.equal(body.order.children[0].name,'見本 空');
  f.draft.resolve({ok:true,confirmationCode:code});await submitReviewed(f);
  await f.get('checkReceipt').onclick();assert.equal(f.calls.at(-1)[1].code,code);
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
  assert.equal(f.calls.some(c=>c[0]==='confirm'),false);
  f.get('parkingBack').click();
  assert.equal(f.get('review').hidden,false);
  f.get('edit').click();
  assert.equal(f.get('entry').hidden,false);
  f.get('parking').checked=true;
  f.get('entry').onsubmit({preventDefault(){}});
  f.get('confirm').click();
  assert.match(f.get('parkingQuestion').textContent,/1台希望/);
  assert.equal(f.calls.at(-1)[1].order.parking,true);
  f.draft.resolve({ok:true,confirmationCode:code});await f.get('parkingSubmit').onclick();
  assert.equal(f.calls.filter(c=>c[0]==='confirm').length,1);
});

test('台帳・LINEの本人確認を待たず駐車台数を表示し、空き更新では履歴を取り直さない',async()=>{
  const identity=Promise.withResolvers();
  const f=fixture({init:()=>identity.promise});
  const opening=f.run('load()');
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(f.get('parkingDetail').textContent,/残り 25台/);
  assert.equal(f.get('entry').querySelector('[type=submit]').disabled,true);
  assert.deepEqual(f.parkingCalls,[{rehearsalInvite:'test',allowRecent:true}]);
  await f.get('parkingUpdate').onclick();
  assert.deepEqual(f.parkingCalls[1],{rehearsalInvite:'test',allowRecent:false});
  assert.equal(f.calls.length,0);identity.resolve();await opening;
  assert.match(f.get('parkingDetail').textContent,/残り 25台/);
  assert.equal(f.calls[0][1].separateParking,true);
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
  const f=fixture({resume:true,init:()=>{initializations++;return identity.promise;},beforeForm:()=>ledger.promise});
  const loading=f.run('load()');
  assert.equal(f.get('entry').hidden,false);
  const button=f.get('entry').querySelector('[type=submit]');
  assert.equal(button.disabled,true);
  const name=f.get('children').querySelector('[name=child]');
  name.value='入力中';name.dispatchEvent(new f.dom.Event('input',{bubbles:true}));
  await f.run('load()');assert.equal(initializations,1);assert.equal(f.calls.length,0);
  identity.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.calls.map(c=>c[0]),['form']);assert.equal(button.disabled,true);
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
