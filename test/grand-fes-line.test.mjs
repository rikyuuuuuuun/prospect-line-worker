import assert from 'node:assert/strict';
import test from 'node:test';
import {handleVenueLine,composeFesReply} from '../src/grand-fes-line.js';

test('old send, requested and unsupported operations cannot send or fetch LINE credentials',async t=>{
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected outbound request');});
  const route='b/tsuruse',routes={[route]:{secretBinding:'SECRET'}};
  for(const action of ['send','requested']) for(const input of [{},{id:'GF27-001',route,channelId:'2011408359'}]) {
    assert.deepEqual(await handleVenueLine(action,input,{SECRET:'fixture'},routes),{ok:false,state:'liff_only'});
  }
  assert.equal(network.mock.callCount(),0);
});
test('a free reply packs sibling receipts while respecting LINE’s message and length limits',()=>{
  const records=Array.from({length:8},(_,i)=>({id:i,text:String(i).repeat(2500)}));
  const {messages,included}=composeFesReply(records);
  assert.equal(messages.length,5);assert.ok(messages.every(m=>m.text.length<=5000));
  assert.deepEqual(included.map(r=>r.id),[7,6,5,4,3]);
  const short=composeFesReply(records.map(r=>({...r,text:String(r.id)})));
  assert.equal(short.messages.length,1);assert.equal(short.included.length,8);
});
