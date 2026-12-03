import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {Window} from 'happy-dom';

const html=await readFile(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const script=html.match(/<script>\s*('use strict';[\s\S]+?)<\/script>/)[1];
const code='a'.repeat(32);
const venueQuery='&v=bdbbe49665b70c98';
const input={phone:'09000000000',school:'見本小学校',children:[{name:'見本 花',kana:'ミホン ハナ',grade:'年少',gender:'女',ticket:'arena'}],
  extra:{arena:0,festival:1},parking:true};
function fixture({resume=false,failConfirm=false,context='utou',query='',form={},receiptResult,init=async()=>{},
    beforeForm,readParking,beforeState,onOrder,onState,at=Date.parse('2026-12-03T12:00:00+09:00'),
    userId='fixture',localStore,tabStore,testMode=true,loggedIn=true,hangInit=false,
    permission='granted',background=false,onVenueChat,onSend,onPrepare,prepareDeadline}={}) {
  const dom=new Window({url:'https://example.invalid/apply?activity=grand-fes-2027'+(testMode?'&rehearsal=test':'')+query});
  dom.document.body.innerHTML=html.slice(html.indexOf('<body'),html.lastIndexOf('<script>'));
  const get=id=>dom.document.getElementById(id);
  const draft=Promise.withResolvers(),delivered=Promise.withResolvers(),calls=[],messages=[],parkingCalls=[],sessions=[];
  let receiptCheck,accepted=false,activeCode,logins=0;
  const later=[],opened=[],prepared=[];
  const result={ok:true,window:{state:'open',remainingMs:600000},maxChildren:6,grades:['年少','年中'],parkingFull:false,ticketFees:{arena:5000,festival:5000,none:4000},
    ...(resume?{resumeDraft:{order:input,confirmationCode:code,remainingMs:180000}}:{}),...form};
  const liff={init,isLoggedIn:()=>loggedIn,getIDToken:()=>'test',getDecodedIDToken:()=>({sub:userId}),
    getContext:()=>{if(context==='unavailable')throw Error('context unavailable');return {type:context};},
    isInClient:()=>context!=='external',login(){logins++;},logout(){},
    permission:{query:async scope=>({state:scope==='chat_message.write'?permission:'denied'})},
    sendMessages:async m=>{messages.push(m);return onSend?.(m);}};
  const reply=(data,status=data.ok?200:400)=>({ok:status<400,status,json:async()=>data});
  const fetch=async(url,opts)=>{
    const action=url.split('/').at(-1);
    if(action==='time')return reply({now:at},200);
    const body=JSON.parse(opts.body);
    if(action==='prepare-order'){
      prepared.push(body);
      if(onPrepare) return onPrepare(body,reply);
      return reply(background?{ok:true,code:body.code,until:at+900000}:{ok:true,available:false});
    }
    if(action==='session'){
      sessions.push(body);return reply({ok:true,identityProof:{payload:'proof',signature:'signature'},expiresAt:at+21600000});
    }
    if(action==='parking'){
      parkingCalls.push(body);
      return reply(readParking?await readParking(parkingCalls.length):{ok:true,checkedAt:at,parkingAvailability:{state:'available',capacity:180,remaining:25}});
    }
    calls.push([action,body]);
    if(action==='venue-chat' && onVenueChat) return onVenueChat(body,reply);
    if(action==='state'){
      if(beforeState) await beforeState();
      if(onState) return onState(body,calls,reply);
      const known=Boolean(accepted || resume || form.receipt || form.resumeDraft || form.pendingVenueOrder);
      return reply({ok:true,state:accepted ? (receiptResult?.ok?'confirmed':'pending') : form.receipt?'confirmed':'missing',
        hasHistory:known,code:body.code||activeCode});
    }
    if(action==='form'){if(beforeForm) await beforeForm();return reply(result);}
    if(action==='order'){
      if(onOrder) return onOrder(body,reply);
      if(failConfirm) return reply({ok:false,message:'fes_input'},400);
      if(!resume) await draft.promise;
      activeCode=body.code;accepted=true;return reply({ok:true,state:'pending',code:body.code});
    }
    return reply(receiptResult||{ok:false,message:'fes_no_receipt'});
  };
  const c={document:dom.document,location:{href:dom.location.href,search:dom.location.search,reload(){},assign:h=>opened.push(h)},localStorage:localStore||dom.localStorage,sessionStorage:tabStore||dom.sessionStorage,
    addEventListener:dom.addEventListener.bind(dom),liff,fetch,URL,URLSearchParams,AbortController,TextEncoder,crypto:globalThis.crypto,Date,clearTimeout,performance,
    setTimeout(fn,ms){
      if([2000,4000,8000,15000].includes(ms)){receiptCheck=fn;return 0;}
      if(ms===10000){if(hangInit) return setTimeout(fn,0);return 0;}
      if(ms===6000 && prepareDeadline){prepareDeadline(fn);return 0;}
      if(ms===12000 || ms===6000) return 0;
      if(ms===500)return setTimeout(fn,500);
      if(ms>=60000)return 0;
      if(ms===14000 || ms>60000) return 0;
      if(ms>0 && ms<=1000 && at<Date.parse('2026-12-20T12:00:00+09:00') && !testMode){later.push(fn);return 0;}
      return setTimeout(fn,0);
    },
    Option:function(label,value){const o=dom.document.createElement('option');o.textContent=label;o.value=value;return o;}};
  c.window=c;vm.createContext(c);
  vm.runInContext(script.replace('__FES_BOOT__',JSON.stringify({now:at,test:testMode,version:2})),c);
  return {get,calls,parkingCalls,sessions,messages,opened,prepared,draft,delivered,run:code=>vm.runInContext(code,c),dom,checkTimer:()=>receiptCheck(),
    logins:()=>logins,localStore:c.localStorage,tabStore:c.sessionStorage};
}

function submitReviewed(f) {
  f.get('confirm').click();
  return f.get('parkingSubmit').onclick();
}

export {fixture,submitReviewed,code,venueQuery,input};
