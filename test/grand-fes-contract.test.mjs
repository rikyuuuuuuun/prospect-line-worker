import assert from 'node:assert/strict';
import test from 'node:test';
import {contracts,windows} from '../fixtures/grand-fes-order-contract.mjs';
import {validateFesOrder,fesOpen} from '../src/grand-fes-order.js';

test('受付の境界・文字・料金選択肢は共有検査データと一致する',()=>{
  const cases=contracts();
  assert.ok(cases.length>=60);
  for(const {label,input,expected} of cases) {
    let actual='ok';
    try {validateFesOrder(input);} catch(error) {actual=error.message;}
    assert.equal(actual,expected,label);
  }
  for(const [instant,testMode,expected] of windows) assert.equal(fesOpen(Date.parse(instant),testMode),expected,instant);
});
