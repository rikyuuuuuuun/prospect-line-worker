import {fixture,input,submitReviewed} from './grand-fes-page.mjs';

// Drive the real HTML on the host with two pages sharing one browser's storage.
// workerd replays exactly these requests with a real Worker-issued session.
async function openPage(device,name,requests) {
  const page=fixture({localStore:device,query:'&v=f094a7128560eb60',background:true,
    testMode:false,at:Date.parse('2026-12-20T12:01:00+09:00'),userId:'U'+'1'.repeat(32),
    onPrepare:(body,reply)=>{
      requests.push(body);
      return reply(body.discard?{ok:true,available:false}:{ok:true,code:body.code,until:Date.parse('2026-12-20T12:16:00+09:00')});
    }});
  await page.run('load()');
  const order=structuredClone(input);order.children[0].name=name;
  page.run('restoreInputs('+JSON.stringify(order)+')');
  page.get('entry').onsubmit({preventDefault(){}});
  await page.run('replyDraft.ready');
  return page;
}
async function capture(staleTab) {
  const prepares=[];
  const first=await openPage(undefined,'先に開いた子',prepares);
  const second=await openPage(first.localStore,'開き直した子',prepares);
  const selected=staleTab?first:second;
  const done=submitReviewed(selected);selected.draft.resolve();await done;
  return {prepares,order:selected.calls.find(([action])=>action==='order')[1],
    messages:selected.messages.flat().map(m=>m.text)};
}
export default async function({provide}) {
  provide('reopenedPage',await capture(false));
  provide('stalePage',await capture(true));
}
