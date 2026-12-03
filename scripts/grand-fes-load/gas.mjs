// 実際のGASコードを、専用の模擬台帳の上で動かす
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Sheet, Book } from './sheets.mjs';
import { gas } from './paths.mjs';
const dir = new URL('apps/line-intake-gateway/src/', gas);
const src = ['コード.gs', 'GrandFes2027.gs', 'GrandFesGoogleForm.gs', 'GrandFesVenueLinks.gs', 'GrandFesStaffLedger.gs'].map(f => readFileSync(new URL(encodeURI(f), dir), 'utf8')).join('\n');
export const gasHash = createHash('sha256').update(src).digest('hex');
export const STAFF_ID = '1dmJbnwB2C0DcevyclJlO4cYf9seAzeUzkM52P9QtMH8';
export function makeGas({ opens, closes, now = () => Date.now(), fetchUrl, staffPhoneText = true, linkRows = 1500 } = {}) {
  const props = new Map([['LINE_WEBHOOK_FORWARD_KEY', 'audit-forward-key-long-enough'], ['GF27_SHARED_INTAKE', '1']]);
  const main = new Book(), staff = new Book();
  const links = main.add(new Sheet('17_LINE会員連携', { rows: 4000 }));
  for (let i = 0; i < linkRows; i++) { const r = Array(26).fill(''); r[1] = 'U' + 'f'.repeat(24) + String(i).padStart(8, '0'); r[6] = 'H' + i; r[13] = '連携済'; links.g[4 + i] = r; }
  const headers = ['受付番号', '参加者氏名', 'フリガナ', '学年', '所属チーム', '会場', '照合方法', '通常練習で使用している小学校名', '参加券', '追加タオル A', '追加タオル B', '駐車場', '当日連絡のつく電話番号', '申込日時', '性別'];
  for (const n of ['参加者一覧', '実機テスト']) { const s = staff.add(new Sheet(n, { text: staffPhoneText ? [13] : [] })); s.g[0] = [...headers, ...Array(11).fill('')]; }
  const logs = [], mails = [];
  let locked = false;
  const ctx = vm.createContext({
    console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: t => ({ setMimeType: () => JSON.parse(t) }) },
    Date: class extends Date { constructor(...a) { super(...(a.length ? a : [now()])); } static now() { return now(); } },
    Utilities: { getUuid: randomUUID, sleep() { }, DigestAlgorithm: { SHA_256: 'sha256' }, computeDigest: (a, s) => Array.from(createHash(a).update(s).digest()).map(b => b > 127 ? b - 256 : b), formatDate: d => new Date(d).toISOString() },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props.get(k) ?? null, setProperty: (k, v) => { props.set(k, String(v)); }, deleteProperty: k => props.delete(k), getProperties: () => Object.fromEntries(props) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => { if (locked) return false; locked = true; return true; }, releaseLock: () => { locked = false; } }), getUserLock: () => ({ tryLock: () => true, releaseLock() { } }) },
    SpreadsheetApp: { openById: id => id === STAFF_ID ? staff : main, flush() { } },
    MailApp: { getRemainingDailyQuota: () => 1000, sendEmail: m => mails.push(m) },
    UrlFetchApp: { fetch: (u, r) => fetchUrl ? fetchUrl(u, r) : { getResponseCode: () => 503, getContentText: () => '{}' } },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo' }, ScriptApp: { getProjectTriggers: () => [] },
  });
  let code = src;
  if (opens) { if (!code.includes("open: '2026-12-20T12:00:00+09:00'")) throw Error('open'); code = code.replace("open: '2026-12-20T12:00:00+09:00'", `open: '${opens}'`); }
  if (closes) { if (!code.includes("close: '2027-01-11T00:00:00+09:00'")) throw Error('close'); code = code.replace("close: '2027-01-11T00:00:00+09:00'", `close: '${closes}'`); }
  vm.runInContext(code, ctx);
  return { ctx, props, main, staff, logs, mails, channels: vm.runInContext('GRAND_FES_LINE_CHANNEL_IDS', ctx),
    venues: vm.runInContext('PROSPECT_LINE_ROUTES', ctx), venueLinks: vm.runInContext('GRAND_FES_VENUE_LINKS', ctx),
    post: (payload, route = 'a/saitama-shibakawa') => ctx.doPost({ parameter: { key: 'audit-forward-key-long-enough', route }, postData: { contents: JSON.stringify(payload) } }) };
}
