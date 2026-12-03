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
export async function credentials(body,env,routes,tokens=new Map()) {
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

export function composeFesReply(receipts) {
  const messages=[],included=[];
  // Keep complete receipts together; prioritize newer siblings if a family's
  // entire history exceeds LINE's five text messages in a single reply.
  for(const receipt of [...receipts].reverse()) {
    if(receipt.text.length>5000) continue;
    const previous=messages.at(-1);
    if(previous && previous.text.length+2+receipt.text.length<=5000) previous.text+='\n\n'+receipt.text;
    else if(messages.length<5) messages.push({type:'text',text:receipt.text});
    else break;
    included.push(receipt);
  }
  return {messages,included};
}

export async function sendVenueReply(body,receipts,env,routes,tokens) {
  if(!body.replyToken || !receipts.length ||
    !receipts.every(r=>validReceipt(r) && r.to===body.user && r.route===body.route)) throw Error('fes_reply_input');
  const {messages}=composeFesReply(receipts);
  if(!messages.length) return {ok:false,status:400};
  const token=await credentials({...body,channelId:receipts[0].channelId},env,routes,tokens);
  if(!token) return {ok:false,status:401};
  // Authentication itself can be slow. Recheck immediately before using LINE's one-use reply token.
  if(!Number.isSafeInteger(body.at) || Date.now()<body.at || Date.now()-body.at>=50000) return {ok:false,status:410};
  const res=await fetch(api+'message/reply',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'manual',signal:timeout(),
    body:JSON.stringify({replyToken:body.replyToken,messages})
  });
  return {ok:res.ok,status:res.status};
}

export async function handleVenueLine(action,body,env,routes) {
  // The legacy relay has no reply token. A deferred result also prevents an older
  // gateway from recording a push that never occurred as successfully delivered.
  if(action==='send' || action==='requested') return {ok:false,state:'liff_only'};
  if(action!=='status') return {ok:false,state:'missing'};
  const token=await credentials(body,env,routes,new Map());
  if(!token) return {ok:false,state:'credentials'};
  const headers={Authorization:'Bearer '+token};
  const res=await fetch(api+'channel/webhook/endpoint',{headers,redirect:'manual',signal:timeout()});
  if(!res.ok) return {ok:false,state:'webhook'};
  const settings=await res.json();
  const ready=settings.active===true && settings.endpoint==='https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+body.route;
  return {ok:ready,state:ready?'ready':'webhook',...(body.includeQuota===true?{quota:await readQuota(headers)}:{})};
}
