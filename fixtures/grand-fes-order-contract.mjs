// The Worker and GAS suites consume identical cases, including cutoff instants in Japan.
export function contracts() {
  const cases=[];
  const base={
    children:[{name:'見本 花',kana:'ミホン ハナ',grade:'小学1年生',gender:'女',ticket:'arena'}],
    extra:{arena:0,festival:0},parking:true,phone:'09000000000'
  };
  function add(label,expected,modify) {
    const input=structuredClone(base);
    modify(input);
    cases.push({label,expected,input});
  }
  function child(field,value,expected) {
    add(field+'='+JSON.stringify(value),expected,o=>{o.children[0][field]=value;});
  }
  for(const grade of ['年少','年中','年長',...['小学','中学','高校'].flatMap((label,i)=>
    Array.from({length:i?3:6},(_,k)=>label+(k+1)+'年生')),'その他']) child('grade',grade,'ok');
  for(const v of ['',null,'小学7年生',2]) child('grade',v,'fes_input');
  for(const v of ['男','女','その他']) child('gender',v,'ok');
  for(const v of ['',null,'回答なし',0]) child('gender',v,'fes_gender');
  for(const v of ['arena','festival','none']) child('ticket',v,'ok');
  for(const v of ['A','',true]) child('ticket',v,'fes_input');
  for(const v of [' 山田 花 ','あ'.repeat(60),'山田𠮷']) child('name',v,'ok');
  for(const v of ['',null,'あ'.repeat(61),'山\u0000田']) child('name',v,'fes_input');
  for(const v of ['かたかな','ﾔﾏﾀﾞ ﾊﾅ','ヷ・ヶ','ア'.repeat(120)]) child('kana',v,'ok');
  for(const v of ['ア'.repeat(121),'　','ー・','山田','ハナ2',null]) child('kana',v,'fes_kana');
  for(const [v,result] of [['2歳','ok'],['ア'.repeat(24),'ok'],['ア'.repeat(25),'fes_input'],[7,'fes_input'],['1\u0001歳','fes_input']])
    add('gradeDetail='+JSON.stringify(v),result,o=>Object.assign(o.children[0],{grade:'その他',gradeDetail:v}));
  for(const [v,result] of [['', 'ok'],['  練習校  ','ok'],['字'.repeat(80),'ok'],['字'.repeat(81),'fes_input'],[' A\u0007B','fes_input'],[true,'fes_input']])
    add('school='+JSON.stringify(v),result,o=>{o.school=v;});
  for(const v of ['０９０－００００－００００','(03) 1234-5678','+819000000000','0123456789','01234567890','+12345678','+123456789012345'])
    add('phone='+v,'ok',o=>{o.phone=v;});
  for(const v of ['012345678','012345678901','090-abc','+012345678','+1234567','+1234567890123456',null,9000000000])
    add('phone='+v,'fes_phone',o=>{o.phone=v;});
  for(const key of ['arena','festival']){
    for(const v of [0,1,9,10]) add(key+'='+v,'ok',o=>{o.extra[key]=v;});
    for(const v of [-1,11,1.5,'1',null]) add(key+'='+JSON.stringify(v),'fes_input',o=>{o.extra[key]=v;});
  }
  for(const v of [true,false,1,'true',null]) add('parking='+JSON.stringify(v),typeof v==='boolean'?'ok':'fes_input',o=>{o.parking=v;});
  for(const n of [0,1,2,6,7]) add('siblings='+n,n>0 && n<=6?'ok':'fes_input',o=>{
    o.children=Array.from({length:n},(_,i)=>({...o.children[0],name:'見本 '+i,ticket:['arena','festival','none'][i%3]}));
  });
  add('normalised siblings','fes_duplicate_child',o=>{o.children[0].name='Ａ 花';o.children.push({...o.children[0],name:'A花'});});
  add('missing children','fes_input',o=>delete o.children);
  add('missing extras','fes_input',o=>delete o.extra);
  add('missing phone','fes_phone',o=>delete o.phone);
  add('invalid child','fes_input',o=>{o.children=[null];});
  return cases;
}

export const windows=[
  ['2026-12-20T11:59:59.999+09:00',false,false],['2026-12-20T12:00:00+09:00',false,true],
  ['2027-01-10T23:59:59.999+09:00',false,true],['2027-01-11T00:00:00+09:00',false,false],
  ['2026-12-20T11:59:59.999+09:00',true,true],['2026-12-20T12:00:00+09:00',true,false]
];
