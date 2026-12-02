import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {Window} from 'happy-dom';

const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const script=html.match(/<script>\s*('use strict';[\s\S]+?)<\/script>/)[1];
const code='a'.repeat(32);
const input={school:'見本小学校',children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',ticket:'arena'}],
  extra:{arena:0,festival:1},parking:true};
function fixture({resume=false,failChat=false,failConfirm=false,context='utou',permission='granted',form={}}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027&rehearsal=test'});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(), delivered=Promise.withResolvers(), calls=[], messages=[];
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{}),...form};
  const liff={init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:'fixture'}),
    getContext:()=>({type:context}),isInClient:()=>context!=='external',permission:{query:async()=>({state:permission})},
    sendMessages:async m=>{messages.push(m); if(failChat)throw Error('LINE unavailable');return delivered.promise;}};
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1); calls.push([action,JSON.parse(opts.body)]);
    const data=action==='form'?result:action==='submit'?await draft.promise:action==='confirm'?
      {ok:!failConfirm,queued:!failConfirm,message:'fes_unavailable'}:{ok:false,message:'fes_no_receipt'};
    return {ok:data.ok,json:async()=>data};
  };
  const c={document:dom.document,location:dom.location,localStorage:dom.localStorage,addEventListener:()=>{},
    liff,fetch,URLSearchParams,AbortSignal,Date,setTimeout,clearTimeout,performance,
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);vm.runInContext(script,c);
  return {get,calls,messages,draft,delivered,run:code=>vm.runInContext(code,c),dom};
}
test('確認画面は仮保存のみ、最終確認を一度だけ受け付け、公式チャットの返答を待たず完了する',async()=>{
  const f=fixture();await f.run('load()');
  f.dom.document.querySelector('[name=child]').value='見本 花';
  f.dom.document.querySelector('[name=kana]').value='ミホン ハナ';f.get('school').value='見本小学校';
  f.get('entry').onsubmit({preventDefault(){}});
  assert.deepEqual(f.calls.map(c=>c[0]),['form','submit']);assert.equal(f.messages.length,0);
  const done=f.get('confirm').onclick(); await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,true);
  f.draft.resolve({ok:true,confirmationCode:code});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.messages.length,1);assert.ok(f.messages[0][0].text.endsWith(code));
  assert.equal(f.get('submitted').hidden,false);
  f.delivered.resolve();await done;
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('saved').hidden,true);
  assert.deepEqual(f.calls.map(c=>c[0]),['form','submit','confirm']);
  await f.get('checkReceipt').onclick();assert.match(f.get('checkResult').textContent,/まだ発行/);
  await f.run('load()');assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,1);
});
test('以前のテスト入力を本人の確認画面に復元し、編集せずに同じ照合番号を送れる',async()=>{
  const f=fixture({resume:true});await f.run('load()');
  assert.equal(f.get('review').hidden,false);assert.match(f.get('summary').textContent,/見本 花/);
  assert.equal(f.get('school').value,input.school);assert.equal(f.get('festival').value,'1');
  assert.equal(f.calls[0][1].resumeDraft,true);assert.equal(f.messages.length,0);
  f.delivered.resolve();await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.deepEqual(f.calls.map(c=>c[0]),['form','confirm']);
});
test('公式トークへの送信に失敗しても、本人認証済みの受付は失われない',async()=>{
  const f=fixture({resume:true,failChat:true});await f.run('load()');await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('review').hidden,true);
  assert.equal(f.calls.at(-1)[1].expectVenueChat,true);
});
test('キューが受理できない場合は完了表示せず再試行できる',async()=>{
  const f=fixture({resume:true,failConfirm:true});await f.run('load()');await f.get('forwardedConfirm').onclick();
  assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);assert.equal(f.messages.length,0);
});
for(const context of ['utou','group','room','external']) test(context+'で転送リンクから本人が申し込み、元のトークには投稿しない',async()=>{
  const f=fixture({resume:true,context});await f.run('load()');
  assert.equal(f.get('review').hidden,false);
  await f.get(context==='utou'?'forwardedConfirm':'confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[1].expectVenueChat,false);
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
  const form={receipt,history:[receipt],delivery:'accepted'};
  const f=fixture({context:'external',form});await f.run('load()');
  assert.match(f.get('history').textContent,/見本 花.*受付番号 TEST-GF27-001/);
  assert.equal(f.get('addOrder').hidden,false);await f.get('addOrder').onclick();
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('school').value,input.school);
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
