import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {Window} from 'happy-dom';
import {FES_GRADES} from '../src/grand-fes-order.js';

const source=readFileSync(new URL('../src/grand-fes.html',import.meta.url),'utf8');
const baseline=JSON.parse(readFileSync(new URL('../fixtures/grand-fes-copy-1962cb9.json',import.meta.url),'utf8'));
const receiptActionCopy=JSON.parse(readFileSync(new URL('../fixtures/grand-fes-receipt-action-copy.json',import.meta.url),'utf8'));
const japanese=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
function visibleLiterals(html) {
  const document=new Window({settings:{disableJavaScriptEvaluation:true,disableJavaScriptFileLoading:true,disableCSSFileLoading:true}}).document;
  document.write(html);
  const values=[];
  function visit(node) {
    if(node.nodeName==='SCRIPT' || node.nodeName==='STYLE') return;
    if(node.nodeType===3) values.push(node.textContent.trim());
    for(const attr of node.attributes||[]) values.push(attr.value);
    for(const child of node.childNodes) visit(child);
  }
  visit(document.documentElement);
  for(const script of document.scripts) {
    for(const match of script.textContent.matchAll(/'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)) {
      const literal=match[0].slice(1,-1);
      if(literal.startsWith('<')) {
        const el=document.createElement('div');el.innerHTML=literal;visit(el);
      } else values.push(literal);
    }
  }
  return [...new Set(values.filter(v=>japanese.test(v)))].sort();
}
test('開始点1962cb9以降の画面文言の追加は、本人が確定控えをトークに残す操作に限る',()=>{
  assert.deepEqual(visibleLiterals(source).filter(value=>!baseline.includes(value)),receiptActionCopy);
});
test('保護者・スタッフの学年・参加券・人数はサーバー検査と一致する',async()=>{
  const {validateFesOrder}=await import('../src/grand-fes-order.js');
  const config=source.match(/let settings=({grades:.*?ticketFees:\{[^}]+\}});/s);
  assert.ok(config);const settings=Function('return ('+config[1]+')')();
  assert.deepEqual(settings.grades,FES_GRADES);
  assert.deepEqual(settings.ticketFees,{arena:5000,festival:5000,none:4000});
  const child={name:'例',kana:'レイ',grade:FES_GRADES[0],gender:'男',ticket:'arena'};
  const order={children:Array.from({length:settings.maxChildren},(_,i)=>({...child,name:child.name+i})),extra:{arena:0,festival:0},phone:'09000000000',parking:false};
  assert.doesNotThrow(()=>validateFesOrder(order));
  order.children.push({...child,name:'追加'});assert.throws(()=>validateFesOrder(order));
});
