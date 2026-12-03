// 監査用：Googleスプレッドシートの動きに近い模擬（書式なしセルの数字文字列は数値化、行数・列数の上限あり）
export class Sheet {
  constructor(name, { rows = 1000, cols = 26, text = [] } = {}) { this.name = name; this.maxRows = rows; this.maxCols = cols; this.text = new Set(text); this.g = []; this.calls = 0; }
  getName() { return this.name; }
  getMaxColumns() { return this.maxCols; }
  getMaxRows() { return this.maxRows; }
  getLastRow() { for (let i = this.g.length - 1; i >= 0; i--) if (this.g[i]?.some(v => v !== '' && v != null)) return i + 1; return 0; }
  insertRowsAfter(_, n) { this.maxRows += n; }
  insertColumnsAfter(_, n) { this.maxCols += n; }
  insertColumnAfter() { this.maxCols += 1; }
  setFrozenRows() { } hideSheet() { } showSheet() { }
  coerce(v, col) {
    if (v == null) return '';
    if (typeof v === 'string' && !this.text.has(col)) {
      if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
      if (v.startsWith('=') || /^\+\d/.test(v)) return v.startsWith('+') ? Number(v) : '#ERROR!';
    }
    if (typeof v === 'string' && v.length > 50000) throw Error('cell too long');
    return v;
  }
  getRangeList(list) { return { clearContent: () => { for (const a of list) this.getRange(a).clearContent(); }, setValue: v => { for (const a of list) this.getRange(a).setValue(v); } }; }
  getRange(r, c, h = 1, w = 1) {
    if (typeof r === 'string') {
      const m = /^([A-Z])(\d+)?(?::([A-Z])(\d+)?)?$/.exec(r); const col = m[1].charCodeAt(0) - 64;
      if (!m[2]) return { setNumberFormat: f => { if (f === '@') this.text.add(col); } };
      const c2 = m[3] ? m[3].charCodeAt(0) - 64 : col, r2 = m[4] ? +m[4] : +m[2];
      return this.getRange(+m[2], col, r2 - m[2] + 1, c2 - col + 1);
    }
    if (r < 1 || c < 1 || h < 1 || w < 1 || r + h - 1 > this.maxRows || c + w - 1 > this.maxCols) throw Error('範囲外 ' + [this.name, r, c, h, w]);
    const self = this;
    const get = () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => { const v = self.g[r - 1 + i]?.[c - 1 + j]; return v ?? ''; }));
    const put = vals => { if (vals.length !== h || vals.some(x => x.length !== w)) throw Error('行数・列数の不一致 ' + self.name); vals.forEach((row, i) => { const t = self.g[r - 1 + i] ||= Array(self.maxCols).fill(''); row.forEach((v, j) => { t[c - 1 + j] = self.coerce(v, c + j); }); }); };
    return {
      getValues: () => { self.calls++; return get(); }, getValue: () => get()[0][0], getDisplayValues: () => get().map(x => x.map(String)),
      setValues: v => { self.calls++; put(v); }, setValue: v => { self.calls++; put(Array.from({ length: h }, () => Array(w).fill(v))); },
      clearContent: () => put(Array.from({ length: h }, () => Array(w).fill(''))), isBlank: () => get().flat().every(v => v === ''), setNumberFormat: f => { if (f === '@') for (let j = 0; j < w; j++) self.text.add(c + j); },
    };
  }
}
export class Book {
  constructor() { this.m = new Map(); }
  add(s) { this.m.set(s.name, s); return s; }
  getSheetByName(n) { return this.m.get(n) || null; }
  insertSheet(n) { return this.add(new Sheet(n)); }
}
