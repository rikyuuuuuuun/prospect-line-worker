import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { localDevice, pageContract } from '../scripts/grand-fes-load/browser.mjs';
import { matchesReceipt, report, scoreParking } from '../scripts/grand-fes-load/score.mjs';

test('load clients use the actual page message exactly once, for live and staff', async () => {
  const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
  const page=pageContract(html);
  assert.deepEqual(page.grace,[2000,4000,8000,15000]);
  for(const [testScope,text] of [[false,'グランドフェスに申し込みました'],[true,'グランドフェステストに申し込みました']]) {
    assert.deepEqual(await page.messages('a'.repeat(32),testScope),[text]);
  }
});

test('an empty ledger cannot pass its load scenario', () => {
  const result=report({
    settings:{profile:'release',latency:4000}, people:[{uid:'fixture',official:true}], forms:[],errors:[],
    started:Date.now(),health:{live:{pending:0,review:0}},app:{
      ledger:()=>[],entries:new Map(),written:new Map(),events:new Map(),
      gas:{staff:{getSheetByName:()=>({g:[[]]})}},stats:{
        invalidVenueAttempts:0,duplicateReplies:0,paid:0,formFailures:0,blocked:0,receivedBatches:[],
      },
    },
  });
  assert.equal(result.passed,false);
  for (const criterion of ['counts','noMissing','ledgerP95','automaticReplies','automaticIds','parentOneLine']) {
    assert.ok(result.failed.includes(criterion),criterion);
  }
});

test('parking checks the real arrival boundary and each overtaking pair', () => {
  const rows=Array.from({length:180},(_,i)=>['','',String(i),'確保']);
  const entries=new Map(rows.map((row,i)=>[row[2],{arrivedAt:i,acceptedAt:i+1}]));
  rows.push(['','','wait','キャンセル待ち'],['','','form','確保']);
  entries.set('wait',{arrivedAt:181,acceptedAt:181});
  entries.set('form',{arrivedAt:180,acceptedAt:185});
  assert.deepEqual(scoreParking(rows,entries),{parkingOvertakes:0,extraUnjustifiedParking:0,missingParkingTimes:0});
  entries.set('form',{arrivedAt:182,acceptedAt:185});
  assert.deepEqual(scoreParking(rows,entries),{parkingOvertakes:1,extraUnjustifiedParking:1,missingParkingTimes:0});
  entries.set('form',{arrivedAt:181,acceptedAt:185});
  assert.equal(scoreParking(rows,entries).parkingOvertakes,0,'equal millisecond arrivals do not overtake');
  entries.set('form',{arrivedAt:182,acceptedAt:180});
  assert.equal(scoreParking(rows,entries).parkingOvertakes,0,'an order stored first keeps its place over a Form answered earlier');
  entries.set('form',{arrivedAt:182});
  assert.equal(scoreParking(rows,entries).missingParkingTimes,1,'a missing shared intake time cannot pass');
});

test('the load driver reopens the actual page, discards the first editor, then sends only the new order', async()=>{
  const page=pageContract(await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8'));
  const preparation=[],orders=[],messages=[],device=localDevice();
  const open=()=>page.openTab({
    uid:'U'+'1'.repeat(32),venueLink:'bdbbe49665b70c98',device,
    request:async(path,data)=>{preparation.push({...data,path});return {ok:true,code:data.code,until:Date.now()+900000};},
    onOrder:async data=>{orders.push(data.code);return {ok:true,state:'pending',code:data.code};},
    onPost:list=>messages.push(...list.map(m=>m.text)),
  });
  const old=open(),order={fixture:1};
  const first=await old.review(order);
  const current=open(),second=await current.review(order);
  assert.ok(first && second && first!==second);
  assert.equal(preparation.length,3);
  assert.equal(preparation[1].editor,preparation[0].editor);
  assert.equal(preparation[1].revision,preparation[0].revision+1);
  assert.equal(preparation[1].discard,true);
  assert.notEqual(preparation[2].editor,preparation[0].editor);
  await old.submit();
  assert.deepEqual(messages,[]);
  await current.submit();
  assert.deepEqual(messages,['グランドフェスに申し込みました']);
  assert.deepEqual(orders,[first,second]);
});

test('number-free receipt checks the exact participant, price, parking, towel and venue',()=>{
  const parent={venue:['link','a/venue'],order:{children:[{name:'架空',kana:'カクウ',grade:'年少',gender:'女',ticket:'arena'}],extra:{arena:0,festival:1}}};
  const row=['GF27-001',0,'U1','確保','','',1,0,0,1,7000];
  const event={uid:'U1',route:'a/venue',text:['【GRAND FES 2027　申込控え】','https://maps.app.goo.gl/zSxYUN3sCygUw4mz6',
    '✅参加者：架空（カクウ）さん','学年：年少・女','エントリー：タオル付き参加券（A アリーナver）',
    'お受け取りいただくタオル：合計2枚','内訳⇒参加券に付く分が1枚（A アリーナ）、追加購入分が1枚（B フェスティバル）',
    '金額：￥7,000','駐車場：1台分を確保しました😊'].join('\n')};
  assert.equal(matchesReceipt(event,parent,row),true);
  for(const word of ['架空','カクウ','年少','A アリーナver','7,000','合計2枚','B フェスティバル','確保しました']) {
    assert.equal(matchesReceipt({...event,text:event.text.replace(word,'違う')},parent,row),false,word);
  }
  assert.equal(matchesReceipt({...event,route:'b/venue'},parent,row),false);
  assert.equal(matchesReceipt({...event,text:event.text+'\n受付番号　GF27-001'},parent,row),false);
  assert.equal(matchesReceipt(event,parent,[...row.slice(0,10),6500]),false);
  const old={...event,text:'【GRAND FES 2027　申込控え】\n受付番号　GF27-001\n架空'};
  assert.equal(matchesReceipt(old,parent,row,'v61'),true);
  assert.equal(matchesReceipt(old,parent,row),false);
});
