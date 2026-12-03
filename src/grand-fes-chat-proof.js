import {credentials} from './grand-fes-line.js';

const marker='グランドフェス トーク確認 ';
const noncePattern=/^[a-f0-9]{32}$/;
const proofLifetime=90000;
export const chatProofNamespace='grand-fes-2027:chat-proof:';

// Each nonce has its own short-lived Durable Object. No order contents are stored.
function proofStore(ctx,nonce) {
  return ctx.exports.GrandFesIntake.getByName(chatProofNamespace+nonce,{locationHint:'apac'});
}

async function ownerTag(nonce,user) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(nonce+':'+user));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function createProof(storage,owner,route,id) {
  const expiresAt=Date.now()+proofLifetime;
  await storage.transaction(async txn=>{
    if(await txn.get('chat-proof')) throw Error('fes_unavailable');
    await txn.put('chat-proof',{owner,route,id,expiresAt});
    await txn.setAlarm(expiresAt);
  });
}

export function updateProof(storage,owner,match) {
  return storage.transaction(async txn=>{
    const proof=await txn.get('chat-proof');
    if(!proof || proof.owner!==owner || Date.now()>=proof.expiresAt) return false;
    if(match.route!==undefined) {
      if(match.route!==proof.route) return false;
      if(!proof.verified) await txn.put('chat-proof',{...proof,verified:true});
      return true;
    }
    if(proof.id!==match.id || !proof.verified || proof.claimed) return false;
    await txn.put('chat-proof',{...proof,claimed:true});
    return true;
  });
}

export async function acceptGrandFesChatProof_(event,route,ctx) {
  if(event?.type!=='message' || event.message?.type!=='text') return false;
  const content=event.message.text;
  if(typeof content!=='string' || !content.startsWith(marker)) return false;
  const nonce=content.slice(marker.length);
  if(!noncePattern.test(nonce)) return false;
  if(event.source?.type==='user' && /^U[a-f0-9]{32}$/i.test(event.source.userId)) {
    await proofStore(ctx,nonce).updateChatProof(await ownerTag(nonce,event.source.userId),{route});
  }
  return true;
}

export async function receiptChatAction(action,body,user,test,env,ctx,routes,forward) {
  const id=body.receiptId;
  if(typeof id!=='string' || !(test ? /^TEST-GF27-\d{3}$/ : /^GF27-(?:\d{3}|[0-9A-F]{8}-[0-9A-F]{4})$/).test(id)) {
    throw Error('fes_input');
  }
  if(action==='chat-proof' && body.challenge!==undefined) {
    const nonce=body.challenge;
    if(typeof nonce!=='string' || !noncePattern.test(nonce)) throw Error('fes_input');
    const verified=await proofStore(ctx,nonce).updateChatProof(await ownerTag(nonce,user),{id});
    return {ok:true,verified};
  }
  // The owner and venue must come from the confirmed row even if the URL was forwarded.
  const venue=await forward(env,null,JSON.stringify({source:'grand_fes_venue_for_receipt',receiptId:id,user,test}));
  if(!venue?.ok || !Object.hasOwn(routes,venue.route) || !/^\d{9,12}$/.test(String(venue.channelId))) throw Error('fes_no_receipt');
  if(action==='chat-proof') {
    const nonce=crypto.randomUUID().replaceAll('-','');
    await proofStore(ctx,nonce).createChatProof(await ownerTag(nonce,user),venue.route,id);
    return {ok:true,challenge:nonce,keyword:marker+nonce};
  }
  const token=await credentials(venue,env,routes,new Map());
  if(!token) throw Error('fes_unavailable');
  const response=await fetch('https://api.line.me/v2/bot/info',{headers:{Authorization:'Bearer '+token},redirect:'manual',signal:AbortSignal.timeout(8000)});
  if(!response.ok) throw Error('fes_unavailable');
  const {basicId}=await response.json();
  if(typeof basicId!=='string' || !/^@[a-zA-Z0-9._-]{1,32}$/.test(basicId)) throw Error('fes_unavailable');
  const keyword=(test?'グランドフェステスト控え ':'グランドフェス控え ')+id;
  return {ok:true,keyword,url:'https://line.me/R/oaMessage/'+encodeURIComponent(basicId)+'/?'+encodeURIComponent(keyword)};
}
