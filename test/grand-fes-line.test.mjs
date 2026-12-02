import assert from 'node:assert/strict';
import test from 'node:test';
import {handleVenueLine} from '../src/grand-fes-line.js';

test('venue receipt uses LINE credentials for the signed venue and only the registered recipient and message',async t=>{
  const route='b/tsuruse',routes={[route]:{secretBinding:'LINE_SECRET_B_TSURUSE'}};
  const env={LINE_SECRET_B_TSURUSE:'fixture'}, id='GF27-001', to='U'+'a'.repeat(32);
  const text='【GRAND FES 2027　申込控え】\n受付番号　'+id, retryKey='ab017b70-2c91-4aaa-bf50-ade21c504fd1';
  let sent=0,issued=0,status=200,acceptedHeader=false;
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    if(url.endsWith('/oauth2/v3/token')){
      issued++;assert.equal(req.body.get('client_id'),'2011408359');assert.equal(req.body.get('client_secret'),'fixture');
      return Response.json({access_token:'scoped-test-token'});
    }
    assert.equal(req.headers.Authorization,'Bearer scoped-test-token');
    if(url.endsWith('/webhook/endpoint')) return Response.json({active:true,endpoint:'https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+route});
    assert.ok(url.endsWith('/message/push'));assert.equal(req.headers['X-Line-Retry-Key'],retryKey);
    assert.deepEqual(JSON.parse(req.body),{to,messages:[{type:'text',text}]});sent++;
    return new Response('{}',{status,headers:acceptedHeader?{'x-line-accepted-request-id':'fixture'}:{}});
  });
  const body={route,id,channelId:'2011408359',to:'untrusted',text:'untrusted'},forward=async(_env,r,p)=>{
    assert.equal(r,route);assert.deepEqual(JSON.parse(p),{source:'grand_fes_delivery_details',id});return {ok:true,id,to,text,retryKey};
  };
  assert.deepEqual(await handleVenueLine('status',body,env,routes),{ok:true,state:'ready'});assert.equal(sent,0);
  assert.deepEqual(await handleVenueLine('send',body,env,routes,forward),{ok:true});
  status=409;assert.deepEqual(await handleVenueLine('send',body,env,routes,forward),{ok:false});
  acceptedHeader=true;assert.deepEqual(await handleVenueLine('send',body,env,routes,forward),{ok:true});
  const before=issued;
  assert.deepEqual(await handleVenueLine('send',body,env,routes,async()=>({ok:false})),{ok:false});
  assert.deepEqual(await handleVenueLine('send',body,env,routes,async()=>({ok:true,id,sent:true})),{ok:true});
  assert.equal(issued,before);assert.equal(sent,3);
  status=200;
  const request={...body,user:to,eventId:'signed-request'};
  assert.deepEqual(await handleVenueLine('requested',request,env,routes,async(_env,r,p)=>{
    assert.equal(r,route);assert.deepEqual(JSON.parse(p),{source:'grand_fes_requested_details',id,user:to,eventId:'signed-request'});
    return {ok:true,id,to,text,retryKey};
  }),{ok:true});
});
