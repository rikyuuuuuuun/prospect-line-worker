export const FES_OPENS = Date.parse('2026-12-20T12:00:00+09:00');
export const FES_CLOSES = Date.parse('2027-01-11T00:00:00+09:00');
export const FES_GRADES = ['年少','年中','年長',...['小学','中学','高校'].flatMap((s,i)=>
  Array.from({length:i===0?6:3},(_,n)=>s+(n+1)+'年生')),'その他'];
export function fesOpen(at,test) { return test ? at<FES_OPENS : at>=FES_OPENS && at<FES_CLOSES; }
const controls=/[\u0000-\u001f\u007f]/;
export function childNameKey(name) { return name.normalize('NFKC').replace(/\s/g,''); }
function schoolName(value) {
  if(value==null || value==='') return '';
  if(typeof value!=='string' || !value.trim() || value.trim().length>80 || controls.test(value.trim())) throw Error('fes_input');
  return value.trim();
}
export function validateFesOrder(input) {
  if(!Array.isArray(input?.children) || !input.children.length || input.children.length>6) throw Error('fes_input');
  const school=schoolName(input.school);
  const children=input.children.map(child=>{
    if(typeof child?.name!=='string') throw Error('fes_input');
    const name=child.name.trim();
    if(!name || name.length>60 || controls.test(name)) throw Error('fes_input');
    const kana=typeof child.kana==='string' ? child.kana.normalize('NFKC').trim().replace(/[ぁ-ゖゝゞ]/g,c=>String.fromCharCode(c.charCodeAt(0)+96)) : '';
    if(kana.length>120 || !/^[ァ-ヺㇰ-ㇿヽヾー・ ]+$/.test(kana) || !/[ァ-ヺㇰ-ㇿ]/.test(kana)) throw Error('fes_kana');
    if(!FES_GRADES.includes(child.grade)) throw Error('fes_input');
    if(!['男','女','その他'].includes(child.gender)) throw Error('fes_gender');
    const detail=child.grade==='その他' ? child.gradeDetail??'' : '';
    if(typeof detail!=='string' || detail.length>24 || controls.test(detail) || !['arena','festival','none'].includes(child.ticket)) throw Error('fes_input');
    return {name,kana,school:child.school==null ? school : schoolName(child.school),grade:child.grade,gradeDetail:detail.trim(),gender:child.gender,ticket:child.ticket};
  });
  if(new Set(children.map(c=>childNameKey(c.name))).size!==children.length) throw Error('fes_duplicate_child');
  if(!input.extra || ![input.extra.arena,input.extra.festival].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10) || typeof input.parking!=='boolean') throw Error('fes_input');
  const phone=typeof input.phone==='string' ? input.phone.normalize('NFKC').replace(/[\s()‐‑‒–—―ー−-]/g,'') : '';
  if(!/^(?:0\d{9,10}|\+[1-9]\d{7,14})$/.test(phone)) throw Error('fes_phone');
  return {school,children,phone,extra:{arena:input.extra.arena,festival:input.extra.festival},parking:input.parking};
}
