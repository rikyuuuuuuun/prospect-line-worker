// Execute the actual HTML's parent-side SDK call. The SDK is a recording double.
import { runInNewContext } from 'node:vm';

export function pageContract(html) {
  const start = html.indexOf('function signalReply(');
  const end = html.indexOf('\n}', start);
  if (start < 0 || end < start) throw Error('Cannot locate signalReply in the bundled page.');
  const fn = html.slice(start, end + 2);
  const source = /const grace\s*=\s*\[([\d,\s]+)\]/.exec(html);
  if (!source) throw Error('Cannot locate the page’s initial polling schedule.');
  return {
    grace: source[1].split(',').map(Number),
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
