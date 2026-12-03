// Execute the actual HTML's parent-side SDK call. The SDK is a recording double.
import { createContext, runInNewContext, Script } from 'node:vm';
import { webcrypto } from 'node:crypto';

function pageFunction(html,signature) {
  const start=html.indexOf(signature);
  const end=html.indexOf('\n}',start);
  if(start<0 || end<start) throw Error('Page function missing: '+signature);
  return html.slice(start,end+2);
}

export function localDevice() {
  const values=new Map();
  return {getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k)};
}

export function pageContract(html) {
  const start = html.indexOf('function signalReply(');
  const end = html.indexOf('\n}', start);
  if (start < 0 || end < start) throw Error('Cannot locate signalReply in the bundled page.');
  const fn = html.slice(start, end + 2);
  const editorStart=html.indexOf('// Each open page owns one editor');
  const prepareStart=html.indexOf('function prepareBackgroundReply(');
  const prepareEnd=html.indexOf('function restoreInputs(',prepareStart);
  if(prepareStart<0 || prepareEnd<prepareStart) throw Error('Preparation block is missing');
  const sourceBlock=editorStart>=0 ? html.slice(editorStart,prepareEnd) : 'let replyDraft;\n'+html.slice(prepareStart,prepareEnd);
  const controller=new Script([
    pageFunction(html,'function storage('),pageFunction(html,'function chatTimeout('),sourceBlock,
    pageFunction(html,'async function confirmOrder('),
    '({review:async input=>{ pending=input;prepareBackgroundReply(input);await replyDraft?.ready;return replyDraft?.intent?.code; },submit:confirmOrder})',
  ].join('\n'));
  const source = /const grace\s*=\s*\[([\d,\s]+)\]/.exec(html);
  if (!source) throw Error('Cannot locate the page’s initial polling schedule.');
  return {
    grace: source[1].split(',').map(Number),
    // Each opening gets a fresh renderer and the device's shared localStorage. The
    // real page decides whether to discard the previous editor, post, and submit.
    openTab({uid,venueLink,device,request,onPost,onOrder}) {
      let sent,receipt,error;
      const button={setAttribute(){},removeAttribute(){}};
      const box={
        window:{localStorage:device,sessionStorage:localDevice()},localStorage:device,crypto:webcrypto,
        hex:bytes=>Buffer.from(bytes).toString('hex'),now:Date.now,Date,setTimeout,clearTimeout,
        scope:'live',user:uid,venueLink,hasVenueLink:true,rehearsal:false,additional:false,legacyDraft:null,
        submitted:false,submitting:false,ready:true,edited:false,pending:null,sentConfirmation:null,document:{hidden:false},
        personalChat:()=>true,decodedUser:()=>uid,readSent:()=>sent,rememberSent:value=>{sent=value;},
        fingerprint:async order=>JSON.stringify(order),getProof:async()=>null,request,
        api:async (action,data)=>action==='order' ? (receipt=await onOrder(data)) : request(action,data),
        client:{permission:{query:async()=>({state:'granted'})},sendMessages:async messages=>onPost(messages)},
        el:()=>button,windowState:()=>'open',saveInput(){},friendly:e=>e.message,status:msg=>{error=msg;},
        showSubmitted:s=>{box.sentConfirmation=s;},updateSubmittedInfo(){},
      };
      const page=controller.runInContext(createContext(box));
      return {review:page.review,submit:async()=>{await page.submit();if(!receipt)throw Error(error||'Missing HTTP order');return receipt;}};
    },
    async messages(code, rehearsal = false) {
      const messages = [];
      const box = { rehearsal, client: { sendMessages: async list => messages.push(...list) }, chatTimeout: p => p };
      const signal = runInNewContext('(' + fn + ')', box);
      const draft = { intent: { code } };
      await Promise.all([signal(draft), signal(draft)]);
      return messages.map(m => m.text);
    },
  };
}
