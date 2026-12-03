import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pageContract } from '../scripts/grand-fes-load/browser.mjs';
import { report } from '../scripts/grand-fes-load/score.mjs';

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
