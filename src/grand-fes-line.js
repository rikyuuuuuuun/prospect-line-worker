export async function handleVenueLine(action, body, env, routes, forward) {
  const routeKey = body.route;
  const route = Object.hasOwn(routes, routeKey) && routes[routeKey];
  const secret = route && (env[route.secretBinding] || (routeKey === 'a/saitama-shibakawa' && env.LINE_CHANNEL_SECRET));
  const channel = String(body.channelId || '');
  if (!secret || !/^\d{9,12}$/.test(channel)) return {ok:false, state:'missing'};
  let receipt;
  if (action === 'send' || action === 'requested') {
    const rehearsal = /^TEST-GF27-\d{3}$/.test(body.id || '');
    if (!rehearsal && !/^GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})$/.test(body.id || '')) return {ok:false};
    // Recipient, text and retry key must come from a confirmed row for this venue.
    const lookup = action === 'requested' ?
      {source:'grand_fes_requested_details',id:body.id,user:body.user,eventId:body.eventId} :
      {source:'grand_fes_delivery_details',id:body.id};
    receipt = await forward(env, routeKey, JSON.stringify(lookup),1);
    if (!receipt?.ok || receipt.id !== body.id) return {ok:false};
    if (receipt.sent) return {ok:true};
    if (!/^U[\da-f]{32}$/i.test(receipt.to) || typeof receipt.text !== 'string' ||
        !receipt.text.startsWith(rehearsal ? '【GRAND FES 2027　実機テスト控え】\n' : '【GRAND FES 2027　申込控え】\n') ||
        !/^[a-f\d-]{36}$/i.test(receipt.retryKey)) return {ok:false};
  }
  const auth = await fetch('https://api.line.me/oauth2/v3/token', {
    method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'client_credentials',client_id:channel,client_secret:secret}),
    redirect:'manual', signal:AbortSignal.timeout(10000),
  });
  if (!auth.ok) return {ok:false,state:'credentials'};
  const {access_token:token} = await auth.json();
  if (!token) return {ok:false,state:'credentials'};
  const headers = {Authorization:'Bearer '+token};
  if (action === 'status') {
    const res = await fetch('https://api.line.me/v2/bot/channel/webhook/endpoint',{headers,redirect:'manual',signal:AbortSignal.timeout(10000)});
    if (!res.ok) return {ok:false,state:'webhook'};
    const settings = await res.json();
    const ready = settings.active === true && settings.endpoint ===
      'https://prospect-line-webhook.line-harness-trampoline.workers.dev/line/'+routeKey;
    return {ok:ready,state:ready?'ready':'webhook'};
  }
  const sent = await fetch('https://api.line.me/v2/bot/message/push', {
    method:'POST',headers:{...headers,'Content-Type':'application/json','X-Line-Retry-Key':receipt.retryKey},
    body:JSON.stringify({to:receipt.to,messages:[{type:'text',text:receipt.text}]}),
    redirect:'manual',signal:AbortSignal.timeout(10000),
  });
  return {ok:sent.status === 200 || (sent.status === 409 && sent.headers.has('x-line-accepted-request-id'))};
}
