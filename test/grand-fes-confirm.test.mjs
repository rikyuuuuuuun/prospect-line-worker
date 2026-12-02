import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {Window} from 'happy-dom';

const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const script=html.match(/<script>\s*('use strict';[\s\S]+?)<\/script>/)[1];
const code='a'.repeat(32);
const input={phone:'09000000000',school:'見本小学校',children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',ticket:'arena'}],
  extra:{arena:0,festival:1},parking:true};
function fixture({resume=false,failChat=false,failConfirm=false,context='utou',permission='granted',form={},receiptResult}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027&rehearsal=test'});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(), delivered=Promise.withResolvers(), calls=[], messages=[];
  let receiptCheck;
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{}),...form};
  const liff={init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:'fixture'}),
    getContext:()=>{if(context==='unavailable')throw Error('context unavailable');return {type:context};},
    isInClient:()=>context!=='external',permission:{query:async()=>({state:permission})},
    sendMessages:async m=>{messages.push(m); if(failChat)throw Error('LINE unavailable');return delivered.promise;}};
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1); calls.push([action,JSON.parse(opts.body)]);
    const data=action==='form'?result:action==='submit'?await draft.promise:action==='confirm'?
      {ok:!failConfirm,queued:!failConfirm,message:'fes_unavailable'}:receiptResult || {ok:false,message:'fes_no_receipt'};
    return {ok:data.ok,json:async()=>data};
  };
  const c={document:dom.document,location:dom.location,localStorage:dom.localStorage,addEventListener:()=>{},
    liff,fetch,URLSearchParams,AbortSignal,Date,clearTimeout,performance,
    setTimeout(fn,ms){if(ms===10000){receiptCheck=fn;return 0;}return setTimeout(fn,ms);},
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);vm.runInContext(script,c);
  return {get,calls,messages,draft,delivered,run:code=>vm.runInContext(code,c),dom,checkTimer:()=>receiptCheck()};
}

test('兄弟を追加しても学校欄は1つで、先頭の子を削除しても家族の入力を引き継ぐ',async()=>{
  const f=fixture();await f.run('load()');f.get('switchEntry').onclick();
  const children=f.get('children');
  const school=f.get('school'),phone=f.get('contactPhone');phone.value='０９０－００００－００００';
  school.value='みほん小学校';
  f.get('add').click();f.get('add').click();
  const boxes=Array.from(children.children);
  assert.equal(children.querySelectorAll('#school').length,1);
  assert.equal(children.querySelectorAll('input[type=checkbox]').length,0);
  boxes[1].querySelector('[name=child]').value='見本 空';
  boxes[0].querySelector('.remove').click();
  assert.equal(children.querySelectorAll('input[type=tel]').length,1);assert.equal(phone.closest('.child'),boxes[1]);
  assert.equal(phone.parentElement.previousElementSibling,school.parentElement);assert.equal(f.run('order()').phone,input.phone);
  assert.equal(f.get('school'),school);
  assert.equal(school.closest('.child'),boxes[1]);
  assert.equal(school.parentElement.previousElementSibling.querySelector('select').name,'ticket');
  assert.equal(f.run('order()').school,'みほん小学校');
  assert.equal(f.run('order()').children[0].name,'見本 空');
  assert.equal(f.run('order()').children.some(c=>'school' in c),false);
  f.get('switchEntry').onclick();assert.equal(school.disabled,false);assert.equal(f.run('order()').school,'みほん小学校');
});
test('学校名付きの公式申込は、最終ボタンで照合メッセージを一度だけ送り、本人確認だけでは確定しない',async()=>{
  const f=fixture();await f.run('load()');
  assert.equal(f.get('sourceChoice'),null);assert.equal(f.get('school').required,true);assert.equal(f.get('school').disabled,false);
  f.dom.document.querySelector('[name=child]').value='見本 花';
  f.dom.document.querySelector('[name=kana]').value='ミホン ハナ';f.get('school').value='見本小学校';f.get('contactPhone').value=input.phone;
  f.get('entry').onsubmit({preventDefault(){}});
  assert.equal(f.calls.at(-1)[1].venueOnly,true);
  assert.equal(f.calls.at(-1)[1].order.school,input.school);assert.match(f.get('summary').textContent,/小学校/);
  assert.deepEqual(f.calls.map(c=>c[0]),['form','submit']);assert.equal(f.messages.length,0);
  const done=f.get('confirm').onclick(); await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,true);
  f.draft.resolve({ok:true,confirmationCode:code});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.messages.length,1);assert.ok(f.messages[0][0].text.endsWith(code));
  assert.equal(f.get('submitted').hidden,true);
  f.delivered.resolve();await done;
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('saved').hidden,true);
  assert.deepEqual(f.calls.map(c=>c[0]),['form','submit']);
  await f.get('checkReceipt').onclick();assert.match(f.get('checkResult').textContent,/まだ発行/);
  await f.run('load()');assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,1);
});
test('以前のテスト入力を本人の確認画面に復元し、編集せずに同じ照合番号を送れる',async()=>{
  const f=fixture({resume:true,context:'external'});await f.run('load()');
  assert.equal(f.get('review').hidden,false);assert.match(f.get('summary').textContent,/見本 花/);
  assert.equal(f.get('school').value,input.school);assert.equal(f.get('festival').value,'1');
  assert.equal(f.calls[0][1].resumeDraft,true);assert.equal(f.messages.length,0);
  f.delivered.resolve();await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.deepEqual(f.calls.map(c=>c[0]),['form','confirm']);
});
test('公式トークへ送信できないときは手動送信用の番号を表示し、転送の場合は入力を保持して小学校名を求める',async()=>{
  const f=fixture({resume:true,failChat:true});await f.run('load()');
  f.get('entry').onsubmit({preventDefault(){}});
  f.draft.resolve({ok:true,confirmationCode:code});await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('review').hidden,true);
  assert.equal(f.get('manualVenue').hidden,false);assert.match(f.get('venueMessage').value,/照合番号/);
  assert.doesNotMatch(f.get('submittedTitle').textContent,/送信しました/);assert.equal(f.calls.some(c=>c[0]==='confirm'),false);
  f.get('useSchool').onclick();assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school').required,true);
  assert.equal(f.dom.document.querySelector('[name=child]').value,'見本 花');
});
test('キューが受理できない場合は完了表示せず再試行できる',async()=>{
  const f=fixture({resume:true,failConfirm:true,context:'external'});await f.run('load()');await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);assert.equal(f.messages.length,0);
});
for(const context of ['utou','group','room','external','unavailable']) test(context+'で転送リンクから本人が申し込み、元のトークには投稿しない',async()=>{
  const f=fixture({resume:true,context});await f.run('load()');
  if(context==='utou'){
    f.get('switchEntry').onclick();f.get('entry').onsubmit({preventDefault(){}});
    f.draft.resolve({ok:true,confirmationCode:code});
  }
  assert.equal(f.get('school').required,true);
  assert.equal(f.get('review').hidden,false);
  await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[1].expectVenueChat,false);
});

test('公式の確認画面から転送用に切り替えると、入力を保持し、照合メッセージを送らず学校名付きで再準備する',async()=>{
  const f=fixture();await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});
  assert.equal(f.calls.at(-1)[1].venueOnly,true);
  assert.equal(f.get('forwardedReview').hidden,false);
  f.get('forwardedReview').onclick();assert.equal(f.get('school').required,true);
  assert.equal(f.get('children').querySelector('[name=child]').value,input.children[0].name);
  assert.equal(f.get('festival').value,'1');assert.equal(f.get('parking').checked,true);
  f.get('entry').onsubmit({preventDefault(){}});
  assert.equal(f.calls.at(-1)[1].venueOnly,undefined);assert.equal(f.calls.at(-1)[1].order.school,input.school);
  f.draft.resolve({ok:true,confirmationCode:code});await f.get('confirm').onclick();
  assert.equal(f.messages.length,0);assert.equal(f.calls.at(-1)[1].expectVenueChat,false);
});

test('会場からの確定を自動照会し、処理中は転送と断定せず、確定時だけ控えを表示する',async()=>{
  for(const confirmed of [false,true]){
    const f=fixture({receiptResult:confirmed?{ok:true,receipt:{id:'TEST-GF27-001'},history:[]}:undefined});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});f.delivered.resolve();
    await f.get('confirm').onclick();f.checkTimer();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.at(-1)[0],'receipt');assert.equal(f.calls.at(-1)[1].code,code);
    assert.equal(f.get('saved').hidden,!confirmed);assert.equal(f.get('submitted').hidden,confirmed);
    assert.equal(f.get('entry').hidden,true);assert.equal(f.messages.length,1);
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
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school').value,input.school);assert.equal(f.get('contactPhone').value,input.phone);
  assert.equal(f.get('children').querySelector('[name=child]').value,'');assert.equal(f.get('festival').value,'0');
  assert.equal(f.get('parking').disabled,true);await f.get('parkingUpdate').onclick();
  assert.equal(f.get('entry').hidden,false);f.get('backToHistory').onclick();
  assert.equal(f.get('saved').hidden,false);await f.get('addOrder').onclick();
  f.get('children').querySelector('[name=child]').value='見本 空';f.get('children').querySelector('[name=ticket]').value='none';
  f.get('entry').onsubmit({preventDefault(){}});
  const body=f.calls.at(-1)[1];assert.equal(body.additional,true);assert.equal(body.order.children.length,1);
  assert.equal(body.order.children[0].name,'見本 空');
  f.draft.resolve({ok:true,confirmationCode:code});await f.get('confirm').onclick();
  await f.get('checkReceipt').onclick();assert.equal(f.calls.at(-1)[1].code,code);
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('saved').hidden,true);
  const closed=fixture({form:{...form,window:{state:'closed'}}});await closed.run('load()');
  assert.equal(closed.get('addOrder').hidden,true);assert.match(closed.get('history').textContent,/TEST-GF27-001/);
});
