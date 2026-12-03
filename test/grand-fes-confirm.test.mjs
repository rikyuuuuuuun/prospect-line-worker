import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,submitReviewed,code,venueQuery,input} from '../fixtures/grand-fes-page.mjs';

async function preparePage(options={}) {
  const f=fixture({query:venueQuery,background:true,...options});
  await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});
  return f;
}
test('開き直しで以前の取消が失敗・時間切れならHTTPだけを使い、遅い応答でも下書きを復活させない',async()=>{
  for(const slow of [false,true]){
    const first=await preparePage();await first.run('replyDraft.ready');
    const began=Promise.withResolvers(),release=Promise.withResolvers();let expire;
    const second=await preparePage({localStore:first.localStore,prepareDeadline:fn=>{expire=fn;},
      onPrepare:async(body,reply)=>{
        assert.equal(body.discard,true);began.resolve();
        if(slow) await release.promise;
        return slow?reply({ok:true,available:false}):reply({ok:false,message:'fes_unavailable'},503);
      }});
    await began.promise;if(slow) expire();await second.run('replyDraft.ready');
    const done=submitReviewed(second);second.draft.resolve();await done;
    release.resolve();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(second.get('submitted').hidden,false);assert.equal(second.messages.length,0);
    assert.equal(second.prepared.length,1);assert.equal(second.calls.filter(([a])=>a==='order').length,1);
  }
});
test('前の取消中に3つ目のタブで開いても、未完了の取消を引き継ぎ最新タブだけが投稿する',async()=>{
  const first=await preparePage();await first.run('replyDraft.ready');
  const blocked=Promise.withResolvers(),proceed=Promise.withResolvers();
  const second=await preparePage({localStore:first.localStore,onPrepare:async(body,reply)=>{
    assert.equal(body.discard,true);blocked.resolve();await proceed.promise;return reply({ok:true,available:false});
  }});
  await blocked.promise;
  const third=await preparePage({localStore:first.localStore});await third.run('replyDraft.ready');
  proceed.resolve();await second.run('replyDraft.ready');
  assert.equal(second.prepared.length,1);
  assert.deepEqual(third.prepared.map(p=>Boolean(p.discard)),[true,true,false]);
  for(const [page,posts] of [[first,0],[second,0]]){
    const done=submitReviewed(page);page.draft.resolve();await done;assert.equal(page.messages.length,posts);
    // A completed HTTP order can be revisited before a sibling is added.
    page.run('rememberSent(null)');
  }
  const done=submitReviewed(third);third.draft.resolve();await done;assert.equal(third.messages.length,1);
});
test('保存場所が使えない端末は従来と同じ1行。投稿直後に開き直しても送った下書きを取り消さない',async()=>{
  const blocked={getItem(){throw Error('blocked');},setItem(){throw Error('blocked');},removeItem(){throw Error('blocked');}};
  const restricted=await preparePage({localStore:blocked});await restricted.run('replyDraft.ready');
  const submitted=submitReviewed(restricted);restricted.draft.resolve();await submitted;
  assert.equal(restricted.messages.length,1);
  const both=fixture({localStore:blocked,query:venueQuery,background:true});
  both.run("window.navigator={locks:{request:()=>Promise.reject(Error('denied'))}}");
  await both.run('load()');both.run('restoreInputs('+JSON.stringify(input)+')');
  both.get('entry').onsubmit({preventDefault(){}});await both.run('replyDraft.ready');
  const fallback=submitReviewed(both);both.draft.resolve();await fallback;
  assert.equal(both.messages.length,1);
  const sdk=Promise.withResolvers(),first=await preparePage({onSend:()=>sdk.promise});await first.run('replyDraft.ready');
  const done=submitReviewed(first);first.draft.resolve();await done;
  assert.equal(first.localStore.getItem('gf27-review:test:fixture'),null);
  const reopened=await preparePage({localStore:first.localStore});await reopened.run('replyDraft?.ready');
  assert.equal(reopened.prepared.length,0);assert.equal(reopened.messages.length,0);
  first.run('rememberSent(null)'); // confirmed first registration; a sibling returns on the same device.
  const sibling=await preparePage({localStore:first.localStore});await sibling.run('replyDraft.ready');
  assert.deepEqual(sibling.prepared.map(p=>Boolean(p.discard)),[false]);
  sdk.resolve();
});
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
  assert.deepEqual(f.calls,[]);
  assert.doesNotMatch(f.get('review').textContent,/円/);
  const done=submitReviewed(f);await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,true);f.draft.resolve({ok:true,confirmationCode:code});await done;
  assert.deepEqual(f.calls.map(c=>c[0]),['order']);assert.equal(f.messages.length,0);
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
test('キューが受理できない場合は完了表示せず再試行できる',async()=>{
  const f=fixture({failConfirm:true,context:'external'});await f.run('load()');
  f.run('restoreInputs('+JSON.stringify(input)+')');f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);assert.equal(f.messages.length,0);
});
for(const context of ['utou','group','room','external','unavailable']) test(context+'で転送リンクから本人が申し込み、元のトークには投稿しない',async()=>{
  const f=fixture({context});await f.run('load()');
  f.run('restoreInputs('+JSON.stringify(input)+')');f.get('entry').onsubmit({preventDefault(){}});
  assert.equal(f.get('school'),null);assert.equal(f.get('review').hidden,false);
  f.draft.resolve();await submitReviewed(f);
  assert.equal(f.get('submitted').hidden,false);assert.equal(f.messages.length,0);
  assert.equal(f.calls.at(-1)[0],'order');
});

test('会場からの確定を自動照会し、処理中は転送と断定せず、確定時は同じ画面に受付番号だけを出す',async()=>{
  for(const confirmed of [false,true]){
    const f=fixture({receiptResult:confirmed?{ok:true,receipt:{id:'TEST-GF27-001'}}:undefined});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});f.draft.resolve({ok:true,confirmationCode:code});f.delivered.resolve();
    await submitReviewed(f);f.checkTimer();await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.calls.map(c=>c[0]),['order','state']);assert.equal(f.calls[1][1].code,f.calls[0][1].code);
    assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('entry').hidden,true);
    assert.equal(f.get('submittedTitle').textContent,confirmed?'申し込みが確定しました':'申し込みを送信しました');
    assert.equal(f.get('checkResult').textContent.includes('TEST-GF27-001'),confirmed);assert.equal(f.messages.length,0);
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
test('非表示中は照会を休み、復帰時はすぐ重複なく状態確認。確定したら照会を終える',async()=>{
  for(const manual of [false,true]){
    let done=false;
    const f=fixture({onState:(body,_,reply)=>reply({ok:true,state:done?'confirmed':'pending',code:body.code,...(done && {id:'TEST-GF27-001'})})});
    await f.run('load()');const clock=receiptClock(f);
    f.run('showSubmitted({code:"'+code+'",at:Date.now()})');
    const hidden=value=>{Object.defineProperty(f.dom.document,'hidden',{configurable:true,value});
      f.dom.document.dispatchEvent(new f.dom.Event('visibilitychange'));};
    hidden(true);assert.equal(clock.count(),0);
    f.dom.dispatchEvent(new f.dom.Event('pageshow'));assert.equal(f.calls.length,0);
    hidden(false);f.dom.dispatchEvent(new f.dom.Event('pageshow'));await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.length,1);assert.equal(clock.count(),1);
    done=true;if(manual) await f.get('checkReceipt').onclick();else await clock.next();
    assert.equal(f.calls.length,2);assert.ok(f.calls.every(([a])=>a==='state'));
    assert.match(f.get('checkResult').textContent,/TEST-GF27-001/);assert.equal(clock.count(),0);
    assert.equal(f.get('submitted').hidden,false);
  }
});

test('確定したら画面を移さず受付番号を出し、公式トークでの控えの受け取りを案内する',async()=>{
  for(const replied of [false,true]){
    const f=fixture({query:venueQuery});await f.run('load()');
    f.run('showSubmitted({code:"'+code+'",at:Date.now(),replyRequested:'+replied+'})');
    assert.equal(f.get('openVenue').hidden,true);assert.equal(f.get('addOrder').hidden,true);
    f.run('showConfirmed(receiptPoll,"TEST-GF27-001")');
    assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('entry').hidden,true);
    assert.equal(f.get('submittedTitle').textContent,'申し込みが確定しました');
    assert.equal(f.get('checkResult').textContent,'受付番号 TEST-GF27-001');
    assert.equal(f.get('checkReceipt').hidden,true);assert.equal(f.get('addOrder').hidden,false);
    assert.equal(f.get('openVenue').hidden,false);assert.equal(f.get('openVenue').className,replied?'secondary':'primary');
    assert.match(f.get('submittedInfo').textContent,replied?/トークに届きます/:/キーワードを送信/);
    assert.equal(f.run('readSent()'),null);assert.equal(f.messages.length,0);
    const back=new f.dom.Event('pageshow');back.persisted=true;f.dom.dispatchEvent(back);
    assert.equal(f.get('submitted').hidden,false);assert.equal(f.get('entry').hidden,true);assert.equal(f.get('status').hidden,true);
  }
});

test('受付済みの家庭が開き直しても控えへ移らず、すぐ新規と同じ画面で追加を申し込める',async()=>{
  const f=fixture({onState:()=>assert.fail('開いただけで受付状況を読まない')});await f.run('load()');
  assert.equal(f.get('entry').hidden,false);assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
  assert.equal(f.get('status').hidden,true);assert.deepEqual(f.calls,[]);
  for(const id of ['saved','history','backToHistory','backToChat']) assert.equal(f.get(id),null);
  assert.equal(f.get('contactPhone').value,'');assert.equal(f.get('parking').disabled,false);
  assert.match(f.get('receiptHelp').textContent,/「グランドフェステスト控え」と送ると届きます/);
  f.run('restoreInputs('+JSON.stringify(input)+')');f.get('entry').onsubmit({preventDefault(){}});
  f.draft.resolve();await submitReviewed(f);
  assert.deepEqual(f.calls.map(c=>c[0]),['order']);assert.equal(f.calls[0][1].additional,true);
});
test('確定後に別のお子さまを申し込むと、前の入力を残さず新しい番号で送る',async()=>{
  const ids=new Map();
  const f=fixture({query:venueQuery,onOrder:(b,reply)=>{ids.set(b.code,'TEST-GF27-00'+(ids.size+1));return reply({ok:true,state:'pending',code:b.code});},
    onState:(b,_,reply)=>reply({ok:true,state:'confirmed',code:b.code,id:ids.get(b.code),hasHistory:true})});
  await f.run('load()');
  for(const expected of ['TEST-GF27-001','TEST-GF27-002']){
    f.run('restoreInputs('+JSON.stringify(input)+')');f.get('entry').onsubmit({preventDefault(){}});
    await submitReviewed(f);await f.get('checkReceipt').onclick();
    assert.equal(f.get('checkResult').textContent,'受付番号 '+expected);
    f.get('addOrder').onclick();
    assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('entry').hidden,false);
    assert.equal(f.get('children').childElementCount,1);assert.equal(f.get('contactPhone').value,'');
    assert.equal(f.get('children').querySelector('[name=child]').value,'');
    assert.equal(f.get('festival').value,'0');assert.equal(f.get('parking').checked,false);
    assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
  }
  assert.equal(new Set(f.calls.filter(c=>c[0]==='order').map(c=>c[1].code)).size,2);
  assert.ok(f.calls.filter(c=>c[0]==='order').every(c=>c[1].additional===true));
});
test('送信直後に閉じた端末だけ受付状況を1回読む。確定済みなら同じ入力を消し、別の入力は残す',async()=>{
  for(const [state,other] of [['confirmed',false],['confirmed',true],['pending',false],['pending',true],['rejected',false],['missing',false]]){
    const lost=Promise.withResolvers(),codes=[];
    const first=fixture({query:venueQuery,onOrder:async(b,reply)=>{codes.push(b.code);await lost.promise;return reply({ok:true,state:'pending',code:b.code});}});
    await first.run('load()');first.run('restoreInputs('+JSON.stringify(input)+')');
    first.get('entry').onsubmit({preventDefault(){}});const flight=submitReviewed(first);
    while(!codes.length) await new Promise(resolve=>setImmediate(resolve));
    const sent=[];
    const f=fixture({query:venueQuery,localStore:first.localStore,tabStore:first.tabStore,
      onOrder:(b,reply)=>{sent.push(b);return reply({ok:true,state:'pending',code:b.code});},
      onState:(b,_,reply)=>reply({ok:true,state,code:b.code,id:state==='confirmed'?'TEST-GF27-001':undefined,
        reason:state==='rejected'?'fes_numbers_exhausted':undefined,hasHistory:true})});
    if(other) f.run("user='fixture';const value={at:Date.now(),input:"+JSON.stringify({...input,children:[{...input.children[0],name:'別の子'}]})+"};"+
      "storage('localStorage',ownDraft(),value);storage('sessionStorage',ownDraft(),value)");
    await f.run('load()');
    assert.deepEqual(f.calls.map(c=>c[0]),['state']);assert.equal(f.calls[0][1].code,codes[0]);
    const moved=state==='pending' && !other;
    assert.equal(f.get('submitted').hidden,!moved);assert.equal(f.get('entry').hidden,moved);
    if(!moved){
      const name=f.get('children').querySelector('[name=child]').value;
      assert.equal(name,other?'別の子':state==='confirmed'?'':input.children[0].name);
      assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
      assert.match(f.get('status').textContent,{confirmed:/確定しています/,pending:/受付を進めています/,rejected:/上限/,missing:/^$/}[state]);
      assert.equal(f.run('readSent()')?.code,['confirmed','rejected'].includes(state)?undefined:codes[0]);
      f.run('restoreInputs('+JSON.stringify({...input,children:[{...input.children[0],name:state==='missing'?input.children[0].name:'別の子'}]})+')');
      f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
      assert.equal(sent.length,1);
      // Only an order that never arrived is sent again under the same number.
      assert.equal(sent[0].code===codes[0],state==='missing');
      assert.equal(f.get('submitted').hidden,false);
    }
    lost.resolve();await flight;
  }
});
test('締切後に開いた家庭には、控えを受け取るキーワードだけを案内する',async()=>{
  const f=fixture({testMode:false,at:Date.parse('2027-01-11T00:00:01+09:00')});await f.run('load()');
  assert.equal(f.get('entry').hidden,true);
  assert.equal(f.get('status').textContent,'大会の申し込みは締め切りました。控えは、会場の公式LINEに「グランドフェス控え」と送ると届きます。');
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
  assert.deepEqual(f.calls,[]);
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

test('LINEと受付の応答前に入力でき、送信済みの確認が届いても入力中の内容を保持する',async()=>{
  const identity=Promise.withResolvers(), ledger=Promise.withResolvers();
  let initializations=0;
  const f=fixture({init:()=>{initializations++;return identity.promise;},beforeState:()=>ledger.promise});
  f.run('user="fixture";rememberSent({code:"'+code+'",at:Date.now(),hash:"x"})');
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
test('E 初回家庭は受付にも台帳にも問い合わせず、送信済みの端末の状態照会は503だけを再試行する',async()=>{
  let calls=0;
  const options={testMode:false,at:opens+1000,onState:(_,__,reply)=>
    ++calls===1 ? reply({ok:false,message:'fes_busy'},503) : reply({ok:true,state:'missing',hasHistory:false})};
  const f=fixture(options);await f.run('load()');
  assert.equal(calls,0);assert.equal(f.sessions.length,1);
  assert.equal(f.get('entry').querySelector('[type=submit]').disabled,false);
  assert.equal('rehearsalInvite' in f.parkingCalls[0],false);
  const again=fixture(options);again.run('user="fixture";rememberSent({code:"'+code+'",at:Date.now(),hash:"x"})');
  await again.run('load()');assert.equal(calls,2);
  assert.ok(again.calls.every(([action,body])=>action==='state' && !('idToken' in body)));
  assert.equal(again.get('entry').querySelector('[type=submit]').disabled,false);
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
  assert.deepEqual(f.calls.map(c=>c[0]),['order','order']);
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

test('切り戻し用の旧受付でも、確定後は台帳の受付番号を同じ画面に出し、続けて申し込める',async()=>{
  for(const confirmed of [false,true]){
    const f=fixture({receiptResult:{ok:true,receipt:{id:'TEST-GF27-010'}},
      onState:(b,_,reply)=>reply(confirmed?{ok:true,state:'confirmed',legacy:true,id:'TEST-GF27-010',code:b.code}:{ok:true,state:'pending',legacy:true,code:b.code}),
      onOrder:(b,reply)=>reply({ok:true,state:'pending',legacy:true,code:b.code})});
    await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);await f.get('checkReceipt').onclick();
    assert.match(f.get('checkResult').textContent,/TEST-GF27-010/);
    assert.deepEqual(f.calls.map(c=>c[0]),confirmed?['order','state']:['order','state','receipt']);
    f.get('addOrder').onclick();assert.equal(f.get('entry').hidden,false);
  }
});
test('初期化の時間切れ後に前のPromiseが完了しても、再試行した本人確認だけを使用する',async()=>{
  const old=Promise.withResolvers();let attempts=0;
  const f=fixture({hangInit:true,init:()=>++attempts===1?old.promise:Promise.resolve()});
  await f.run('load()');assert.equal(f.get('reload').hidden,false);assert.equal(f.sessions.length,0);
  await f.get('reload').onclick();assert.equal(f.sessions.length,1);
  old.resolve();await new Promise(r=>setImmediate(r));assert.equal(f.sessions.length,1);
  assert.deepEqual(f.calls,[]);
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
    assert.deepEqual(checks,[codes[0]]);
    if(oldState==='pending'){
      // The earlier order arrived. The edited one is neither sent nor shown as sent until pressed again.
      assert.equal(codes.length,1);assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);
      assert.match(f.get('status').textContent,/今の内容はまだ送信していません/);
      await submitReviewed(f);
    }
    assert.equal(f.get('submitted').hidden,false);assert.equal(new Set(codes).size,2);
  }
});
test('送信直後に閉じてすぐ開き直し、未着のうちに別の内容を入れても、前の申込の確定を今回の完了として見せない',async()=>{
  for(const later of ['pending','confirmed']){
    const lost=Promise.withResolvers(),codes=[];
    const first=fixture({query:venueQuery,onOrder:async(b,reply)=>{codes.push(b.code);await lost.promise;return reply({ok:true,state:'pending',code:b.code});}});
    await first.run('load()');first.run('restoreInputs('+JSON.stringify(input)+')');
    first.get('entry').onsubmit({preventDefault(){}});const flight=submitReviewed(first);
    while(!codes.length) await new Promise(resolve=>setImmediate(resolve));
    const sent=[];let checks=0;
    const f=fixture({query:venueQuery,background:true,localStore:first.localStore,tabStore:first.tabStore,
      onOrder:(b,reply)=>{sent.push(b);return reply({ok:true,state:'pending',code:b.code});},
      onState:(b,_,reply)=>{const state=b.code!==codes[0]?'confirmed':checks++?later:'missing';
        return reply({ok:true,state,code:b.code,id:state==='confirmed'?(b.code===codes[0]?'TEST-GF27-001':'TEST-GF27-002'):undefined,hasHistory:true});}});
    await f.run('load()');
    const other={...input,children:[{...input.children[0],name:'別の子'}]};
    f.run('restoreInputs('+JSON.stringify(other)+')');f.get('entry').onsubmit({preventDefault(){}});await submitReviewed(f);
    assert.equal(sent.length,0);assert.equal(f.get('submitted').hidden,true);assert.equal(f.get('review').hidden,false);
    assert.equal(f.get('status').hidden,false);assert.match(f.get('status').textContent,/今の内容はまだ送信していません/);
    assert.equal(f.run('readSent()'),null);
    await f.run('replyDraft?.ready');await submitReviewed(f);
    assert.equal(sent.length,1);assert.notEqual(sent[0].code,codes[0]);assert.equal(sent[0].order.children[0].name,'別の子');
    assert.equal(f.messages.length,1);
    await f.get('checkReceipt').onclick();
    assert.equal(f.get('checkResult').textContent,'受付番号 TEST-GF27-002');
    lost.resolve();await flight;
  }
});

async function confirmedPage(id,options={}) {
  const f=fixture({query:venueQuery,...options});await f.run('load()');
  f.run('showSubmitted({code:"'+code+'",at:Date.now()});showConfirmed(receiptPoll,"'+id+'")');
  return f;
}
test('公式トークの指定先を検証し、同じ受付番号の無料キーワードだけを入力欄に渡す',async()=>{
  const id='GF27-ABCD1234-12AB',base='https://line.me/R/oaMessage/%40club01',keyword='グランドフェス控え '+id;
  for(const [link,word,allowed] of [[base,keyword,true],['https://example.invalid/?next='+base,keyword,false],
    [base,'グランドフェス控え',false],[base,keyword.replace(id,'GF27-002'),false],[base,'受付番号　'+id,false]]){
    const f=await confirmedPage(id,{context:'external',testMode:false,at:Date.parse('2026-12-20T12:01:00+09:00'),
      onVenueChat:(b,reply)=>{assert.equal(b.receiptId,id);return reply({ok:true,url:link,keyword:word});}});
    assert.equal(f.calls.length,0);await f.get('openVenue').onclick();
    assert.equal(f.opened.length,allowed?1:0);assert.equal(f.messages.length,0);
    if(allowed)assert.equal(f.opened[0],base+'/?'+encodeURIComponent(keyword));
    else assert.match(f.get('venueResult').textContent,/「グランドフェス控え GF27-ABCD1234-12AB」と送ってください。/);
    assert.equal(f.get('openVenue').disabled,false);
  }
  const odd=await confirmedPage('GF27-XYZ');assert.equal(odd.get('openVenue').hidden,true);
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
test('同じお子さまを再度申し込んでも画面では止めず、駐車は通常の質問にする',async()=>{
  const f=fixture({onOrder:(b,reply)=>reply({ok:true,state:'pending',code:b.code}),
    onState:(b,_,reply)=>reply({ok:true,state:'confirmed',hasHistory:true,id:'TEST-GF27-002',code:b.code})});
  await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
  f.get('entry').onsubmit({preventDefault(){}});f.get('confirm').click();
  assert.match(f.get('parkingQuestion').textContent,/1台希望する/);
  assert.deepEqual(Array.from(f.get('parkingDialog').querySelectorAll('button'),b=>b.textContent),['申し込む','前画面に戻る']);
  await f.get('parkingSubmit').onclick();await f.get('checkReceipt').onclick();
  assert.equal(f.calls[0][1].additional,true);
  assert.match(f.get('checkResult').textContent,/TEST-GF27-002/);assert.equal(f.messages.length,0);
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

test('会場URLなしでは確認案内・自動投稿・控えのボタンを出さない',async()=>{
  for(const query of ['',venueQuery,'&v=invalid']){
    const f=fixture({query,background:true});await f.run('load()');f.run('restoreInputs('+JSON.stringify(input)+')');
    f.get('entry').onsubmit({preventDefault(){}});await f.run('replyDraft?.ready');
    const known=query===venueQuery;
    assert.equal(f.get('confirmHelp').hidden,!known);
    const done=submitReviewed(f);f.draft.resolve();await done;assert.equal(f.messages.length,known?1:0);
    assert.equal(f.get('submittedInfo').textContent.includes('トークに届きます'),known);
    f.run('showConfirmed(receiptPoll,"TEST-GF27-001")');
    assert.equal(f.get('openVenue').hidden,!known);
    assert.equal(f.calls.some(([a])=>['chat-proof','form','receipt'].includes(a)),false);
  }
});

