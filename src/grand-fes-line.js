const api='https://api.line.me/v2/bot/';
const timeout=()=>AbortSignal.timeout(10000);

async function fetchToken(channel,secret) {
  const auth=await fetch('https://api.line.me/oauth2/v3/token',{
    method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},redirect:'manual',signal:timeout(),
    body:new URLSearchParams({grant_type:'client_credentials',client_id:channel,client_secret:secret})
  });
  return auth.ok ? (await auth.json()).access_token : null;
}

// A batch owns its cache. Cache the promise so even concurrent deliveries to one venue share the request.
async function credentials(body,env,routes,tokens) {
  const route=Object.hasOwn(routes,body.route) && routes[body.route];
  const secret=route && (env[route.secretBinding] || (body.route==='a/saitama-shibakawa' && env.LINE_CHANNEL_SECRET));
  const channel=String(body.channelId || '');
  if(!secret || !/^\d{9,12}$/.test(channel)) return null;
  const key=body.route+':'+channel;
  if(!tokens.has(key)) tokens.set(key,fetchToken(channel,secret));
  return tokens.get(key);
}

function validReceipt(receipt) {
  const rehearsal=/^TEST-GF27-\d{3}$/.test(receipt.id);
  return (rehearsal || /^GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})$/.test(receipt.id)) &&
    /^U[\da-f]{32}$/i.test(receipt.to) && typeof receipt.text==='string' &&
    receipt.text.startsWith(rehearsal ? '【GRAND FES 2027　実機テスト控え】\n' : '【GRAND FES 2027　申込控え】\n') &&
    /^[a-f\d-]{36}$/i.test(receipt.retryKey);
}

async function readQuota(headers) {
  const query=async suffix=>{
    const res=await fetch(api+'message/quota'+suffix,{headers,redirect:'manual',signal:timeout()});
    if(!res.ok) throw Error('quota_unavailable');
    return res.json();
  };
  try {
    const [quota,usage]=await Promise.all([query(''),query('/consumption')]);
    const used=usage.totalUsage;
    if(!Number.isSafeInteger(used) || used<0) return null;
    if(quota.type==='none') return {type:'none',limit:null,used,remaining:null};
    if(quota.type!=='limited' || !Number.isSafeInteger(quota.value) || quota.value<0) return null;
    return {type:'limited',limit:quota.value,used,remaining:Math.max(0,quota.value-used)};
  } catch {return null;}
}

export async function sendVenueReply(body,receipts,env,routes,tokens) {
  if(!body.replyToken || !receipts.length || receipts.length>5 ||
    !receipts.every(r=>validReceipt(r) && r.to===body.user && r.route===body.route)) throw Error('fes_reply_input');
  const token=await credentials({...body,channelId:receipts[0].channelId},env,routes,tokens);
  if(!token) return {ok:false,status:401};
  const res=await fetch(api+'message/reply',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'manual',signal:timeout(),
    body:JSON.stringify({replyToken:body.replyToken,messages:receipts.map(r=>({type:'text',text:r.text}))})
  });
  return {ok:res.ok,status:res.status};
}

export async function handleVenueLine(action,body,env,routes,forward,tokens=new Map()) {
  const channel=String(body.channelId||'');
  if(!Object.hasOwn(routes,body.route) || !/^\d{9,12}$/.test(channel) ||
    !(env[routes[body.route].secretBinding] || (body.route==='a/saitama-shibakawa' && env.LINE_CHANNEL_SECRET))) {
    return {ok:false,state:'missing'};
  }
  let receipt;
  if(action==='send' || action==='requested') {
    if(!/^(?:TEST-GF27-\d{3}|GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4}))$/.test(body.id||'')) return {ok:false};
    const lookup=action==='requested' ?
      {source:'grand_fes_requested_details',id:body.id,user:body.user,eventId:body.eventId} :
      {source:'grand_fes_delivery_details',id:body.id};
    receipt=await forward(env,body.route,JSON.stringify(lookup),1);
    if(!receipt?.ok || receipt.id!==body.id) return {ok:false};
    if(receipt.monthly) return {ok:false,state:'monthly'};
    if(receipt.sent) return {ok:true};
    if(!validReceipt(receipt)) return {ok:false};
  }
  const token=await credentials(body,env,routes,tokens);
  if(!token) return {ok:false,state:'credentials'};
  const headers={Authorization:'Bearer '+token};
  if(action==='status') {
    const res=await fetch(api+'channel/webhook/endpoint',{headers,redirect:'manual',signal:timeout()});
    if(!res.ok) return {ok:false,state:'webhook'};
    const settings=await res.json();
    const ready=settings.active===true && settings.endpoint==='https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+body.route;
    return {ok:ready,state:ready?'ready':'webhook',...(body.includeQuota===true?{quota:await readQuota(headers)}:{})};
  }
  const sent=await fetch(api+'message/push',{
    method:'POST',headers:{...headers,'Content-Type':'application/json','X-Line-Retry-Key':receipt.retryKey},
    body:JSON.stringify({to:receipt.to,messages:[{type:'text',text:receipt.text}]}),redirect:'manual',signal:timeout()
  });
  if(sent.status===429) {
    const msg=await sent.json().catch(()=>({}));
    // Other 429s include per-channel rate and concurrent request limits; those must be retried.
    if(typeof msg.message==='string' && /reached your monthly limit\.?$/i.test(msg.message.trim())) return {ok:false,state:'monthly'};
  }
  return {ok:sent.status===200 || (sent.status===409 && sent.headers.has('x-line-accepted-request-id'))};
}

// Old or mixed webhook envelopes still request their push through the authenticated GAS relay.
// Use the ledger's verified retry key here as well, so retrying a failed N-column write cannot
// repeat a monthly-limit request or send a second copy.
export async function relayVenueLine(action,body,env,routes,forward,store) {
  if(!store || !['send','requested'].includes(action)) return handleVenueLine(action,body,env,routes,forward);
  let receipt;
  const result=await handleVenueLine(action,body,env,routes,async(...args)=>{
    receipt=await forward(...args);
    if(!receipt?.ok || receipt.id!==body.id || !receipt.retryKey) return receipt;
    const saved=await store.receiptCheckpoint(receipt.retryKey);
    if(saved==='sent') return {...receipt,sent:true};
    if(saved==='monthly') return {...receipt,monthly:true};
    return receipt;
  });
  if(receipt?.ok && receipt.id===body.id && receipt.retryKey && (result.ok || result.state==='monthly')) {
    await store.receiptCheckpoint(receipt.retryKey,result.ok?'sent':'monthly');
  }
  if(result.state==='monthly') await store.deliveryMetric(body.id,'monthly');
  return result;
}
