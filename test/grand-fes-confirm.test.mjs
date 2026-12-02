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
function fixture({resume=false,failChat=false}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027&rehearsal=test'});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(), delivered=Promise.withResolvers(), calls=[], messages=[];
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{})};
  const liff={init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:'fixture'}),
    getContext:()=>({type:'utou'}),isInClient:()=>true,permission:{query:async()=>({state:'granted'})},
    sendMessages:async m=>{messages.push(m); if(failChat)throw Error('LINE unavailable');return delivered.promise;}};
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1); calls.push([action,JSON.parse(opts.body)]);
    const data=action==='form'?result:action==='submit'?await draft.promise:{ok:false,message:'fes_no_receipt'};
    return {ok:data.ok,json:async()=>data};
  };
  const c={document:dom.document,location:dom.location,localStorage:dom.localStorage,addEventListener:()=>{},
    liff,fetch,URLSearchParams,AbortSignal,Date,setTimeout,clearTimeout,performance,
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);vm.runInContext(script,c);
  return {get,calls,messages,draft,delivered,run:code=>vm.runInContext(code,c),dom};
}
test('確認画面で仮保存を始め、LINEの成功直後に控え照会を待たず完了する',async()=>{
  const f=fixture();await f.run('load()');
  f.dom.document.querySelector('[name=child]').value='見本 花';
  f.dom.document.querySelector('[name=kana]').value='ミホン ハナ';f.get('school').value='見本小学校';
  f.get('entry').onsubmit({preventDefault(){}});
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
  const f=fixture({resume:true});await f.run('load()');
  assert.equal(f.get('review').hidden,false);assert.match(f.get('summary').textContent,/見本 花/);
  assert.equal(f.get('school').value,input.school);assert.equal(f.get('festival').value,'1');
  assert.equal(f.calls[0][1].resumeDraft,true);assert.equal(f.messages.length,0);
  f.delivered.resolve();await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,false);assert.deepEqual(f.calls.map(c=>c[0]),['form']);
});
test('LINE送信が失敗した時は完了を表示せず、同じ内容を再試行できる',async()=>{
  const f=fixture({resume:true,failChat:true});await f.run('load()');await f.get('confirm').onclick();
  assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);
  assert.equal(f.get('confirm').disabled,false);assert.equal(f.dom.localStorage.length,0);
});

test('受付済み画面はトークへ案内し、未送信の控えだけLINEで受け取りを依頼できる',async()=>{
  const f=fixture();await f.run('load()');
  assert.equal(f.calls[0][1].statusOnly,true);
  const receipt={id:'TEST-GF27-001'};
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'accepted'})+')');
  assert.equal(f.get('saved').hidden,false);assert.equal(f.get('retry').hidden,true);
  assert.match(f.get('delivery').textContent,/トークでご確認/);
  assert.doesNotMatch(f.get('saved').textContent,/TEST-GF27-001|リンク|タオル|駐車場/);
  assert.equal(f.get('saved').querySelector('a'),null);
  f.run('showAccepted('+JSON.stringify({receipt,delivery:'pending'})+')');
  assert.equal(f.get('retry').hidden,false);
  f.delivered.resolve();await f.get('retry').onclick();
  assert.match(f.messages[0][0].text,/申込控えを受け取る\nTEST-GF27-001$/);
});
