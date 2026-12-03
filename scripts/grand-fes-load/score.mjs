const ticket = { arena: 'タオル付き・A アリーナ', festival: 'タオル付き・B フェスティバル', none: 'タオルなし' };
function p95(samples) {
  const sorted = samples.toSorted((a,b) => a-b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length*.95)-1]) : null;
}

export function report({ settings, people, forms, app, health, started, errors }) {
  const rows=app.ledger(), all=[...people,...forms], byUid=new Map(all.map(r=>[r.uid,r]));
  const byId=new Map(rows.map(row=>[row[0],row])), byOwner=new Map(rows.toReversed().map(row=>[row[2],row]));
  const repeats=people.filter(p=>p.again).map(p=>p.again);
  const repeatById=new Map(repeats.map(r=>[r.id,r])),repeatByEvent=new Map(repeats.map(r=>[r.event,r]));
  const staff=app.gas.staff.getSheetByName('参加者一覧').g.slice(1).filter(row=>row?.[0]);
  const expected=[];
  let missing=0,wrongParking=0,wrongReceipt=0;
  const parking=scoreParking(rows,app.entries);
  for(const row of rows) {
    const record=byOwner.get(row[2])===row ? byUid.get(row[2]) : repeatById.get(row[0]);
    if (!record) { missing++; continue; }
    const order=record.order;
    const team=record.venue ? record.venue[1][0].toUpperCase() : '要確認';
    const venue=record.venue ? app.gas.venues[record.venue[1]].venue.replace(/^\d+_/,'') : '要確認';
    order.children.forEach((c,i)=>expected.push([
      row[0],c.name,c.kana,c.gradeDetail ? c.grade+'（'+c.gradeDetail+'）' : c.grade,team,venue,
      record.venue ? '会場別URL' : '要確認',c.school||order.school||'',ticket[c.ticket],
      i ? '' : order.extra.arena,i ? '' : order.extra.festival,i ? '' : row[3],order.phone,row[1],c.gender,
    ]));
  }
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const staffErrors=Math.abs(staff.length-expected.length)+expected.slice(0,staff.length)
    .filter((item,i)=>!same(item,staff[i].slice(0,item.length))).length;
  let wrongOwnerVenue=0;
  for(const event of app.events.values()) {
    if (!event.replyAt) continue;
    const second=repeatByEvent.get(event);
    if(!matchesReceipt(event,second||byUid.get(event.uid),second ? byId.get(second.id) : byOwner.get(event.uid),settings.receiptFormat)) wrongOwnerVenue++;
  }
  const auto=people.filter(p=>p.official), keywords=people.filter(p=>!p.official || !p.event?.replyAt);
  const reopened=people.filter(p=>p.reopened);
  for (const p of people) {
    if ((p.visible && p.visible.id!==byOwner.get(p.uid)?.[0]) || (p.autoId && p.autoId!==byOwner.get(p.uid)?.[0])) wrongReceipt++;
    if (p.visible?.parking && p.visible.parking!==byOwner.get(p.uid)?.[3]) wrongParking++;
  }
  const writtenAfter=(key)=>all.filter(r=>r[key] && app.written.has(r.uid)).map(r=>app.written.get(r.uid)-r[key]);
  const elapsed=writtenAfter('clicked');
  const stats={
    submitted:people.filter(p=>p.accepted).length, lineRows:rows.filter(r=>r[11]!=='google-form').length,
    formRows:rows.filter(r=>r[11]==='google-form').length, totalRows:rows.length,
    missing:missing+all.filter(p=>!byOwner.has(p.uid)).length, duplicateHouseholds:rows.length-byOwner.size-repeats.length,
    duplicateIds:rows.length-byId.size, sequenceErrors:rows.filter((r,i)=>r[0]!=='GF27-'+String(i+1).padStart(3,'0')).length,
    overtakes:rows.filter((r,i)=>i && +rows[i-1][1]>=+r[1]).length,
    parking:rows.filter(r=>r[3]==='確保').length, waiting:rows.filter(r=>r[3]==='キャンセル待ち').length,
    ...parking,
    rowsP95msFromClick:p95(elapsed), rowsP95msFromResponse:p95(writtenAfter('accepted')),
    staffRows:staff.length, expectedStaffRows:expected.length, staffErrors,
    official:auto.length, autoReplies:auto.filter(p=>p.event?.replyAt).length, keywords:keywords.length,
    repeats:repeats.length,repeatRows:repeats.filter(r=>byId.get(r.id)?.[2]===r.uid && byOwner.get(r.uid)[0]!==r.id).length,
    repeatParking:repeats.filter(r=>byId.get(r.id)?.[3]!=='同一家庭の追加枠なし').length,
    repeatReplies:repeats.filter(r=>r.event?.replyAt).length,
    reopened:reopened.length,reopenPrepared:reopened.filter(p=>p.previousCode && p.staged && p.code!==p.previousCode && p.discards===1).length,
    reopenedOfficial:reopened.filter(p=>p.official).length,reopenedReplies:reopened.filter(p=>p.event?.replyAt).length,
    reopenEventsBeforeHttp:reopened.filter(p=>p.event && p.event.at<p.orderDispatchedAt).length,
    firstKeywordReplies:keywords.filter(p=>p.keyword?.[0]?.replyAt).length,
    keywordReplies:keywords.filter(p=>p.keyword?.some(e=>e.replyAt)).length,
    keywordNotDispatched:keywords.filter(p=>!p.keyword?.length).length,
    autoIds:people.filter(p=>p.autoId).length, visibleDetails:people.filter(p=>p.visible).length,
    wrongReceipt, wrongParking, wrongOwnerVenue, wrongLineChannel:app.stats.invalidVenueAttempts,
    duplicateReplies:app.stats.duplicateReplies, paid:app.stats.paid,
    parentMessageErrors:people.filter(p=>!p.messages || (p.staged===false ? p.messages.length!==0 :
      p.messages.length!==1 || p.messages[0]!=='グランドフェスに申し込みました')).length,
    review:health.live.review, pending:health.live.pending, timeSeconds:Math.round((Date.now()-started)/1000),
    calls:app.stats.gasCalls, gasPeak:app.stats.peak, gasCeilingExceeded:app.stats.exceeded,
    linkReadFailures:app.stats.memberFailures, blockedUnknownDestinations:app.stats.blocked,
    sizes:[...new Set(app.stats.receivedBatches.map(b=>b.size))].sort((a,b)=>a-b),
    rejectionSizes:app.stats.receivedBatches.filter(b=>!b.ok).map(b=>[b.size,b.message]),
    failedClients:people.filter(p=>p.error).map(p=>p.error), backgroundErrors:errors, endpointErrors:app.stats.apiErrors,
    loopbackRetries:app.stats.transportRetries,
  };
  const mixed=people.length+forms.length;
  const checks={
    familiesAccepted: stats.submitted===people.length, counts:stats.lineRows===people.length+repeats.length && stats.formRows===forms.length,
    noMissing:stats.missing===0, unique:stats.duplicateHouseholds===0 && stats.duplicateIds===0,
    fifo:stats.overtakes===0 && stats.sequenceErrors===0,
    parking:stats.parking>=Math.min(mixed,180) && stats.parking<=Math.min(mixed,185) &&
      !parking.extraUnjustifiedParking && !parking.parkingOvertakes && !parking.missingParkingTimes,
    staff:!stats.staffErrors, receipts:!stats.wrongReceipt && !stats.wrongParking && !wrongOwnerVenue && !stats.wrongLineChannel,
    freeAndUnique:!stats.paid && !stats.duplicateReplies,
    noReview:stats.review===0 && stats.pending===0,
    fixtures:app.stats.formFailures===0 && stats.blockedUnknownDestinations===0 && !errors.length,
  };
  if (settings.profile!=='compat') checks.parentOneLine=stats.parentMessageErrors===0;
  if(settings.reopen) checks.reopen=stats.reopened===people.filter(p=>(p.n*53)%100<settings.reopen).length &&
    stats.reopened>0 && stats.reopenPrepared===stats.reopened && stats.reopenEventsBeforeHttp>0;
  if(settings.again) checks.again=repeats.length===people.filter(p=>(p.n*29)%100<settings.again).length &&
    repeats.length>0 && stats.repeatRows===repeats.length && stats.repeatParking===0 &&
    stats.repeatReplies>=Math.ceil(.95*people.filter(p=>p.again && p.official).length);
  if(settings.linkOutage) checks.outageInjected=stats.linkReadFailures>0;
  if (!settings.outage && !settings.linkOutage) {
    if (settings.profile==='compat') {
      checks.receiptsRemainOperational=stats.autoReplies>0 && stats.keywordReplies>0 &&
        stats.keywordNotDispatched===0 && stats.autoReplies+stats.keywordReplies===people.length &&
        stats.visibleDetails===people.length;
    } else {
      checks.ledgerP95=elapsed.length===mixed && stats.rowsP95msFromClick<=60000;
      if(settings.latency<=4000 && settings.profile!=='ledger'){
        checks.automaticReplies=stats.autoReplies>=Math.ceil(.95*auto.length);
        checks.automaticIds=stats.autoIds===people.length;
        checks.firstKeyword=stats.keywordNotDispatched===0 && stats.firstKeywordReplies>=Math.ceil(.9*stats.keywords);
      }
    }
  }
  const failed=Object.keys(checks).filter(k=>!checks[k]);
  const timeline=rows.map(row=>({
    id:row[0],source:row[11]==='google-form'?'form':'line',household:byUid.get(row[2])?.n,repeat:repeatById.has(row[0]),
    clickedAt:byUid.get(row[2])?.clicked,arrivedAt:app.entries.get(row[2])?.arrivedAt,
    acceptedAt:app.entries.get(row[2])?.acceptedAt,writtenAt:app.written.get(row[2]),parking:row[3],
  }));
  return {passed:!failed.length,failed,settings,measuredThrough:settings.profile==='ledger'?'ledger-complete':'clients-complete',versions:app.versions,stats,checks,health,timeline};
}

export function matchesReceipt(event,parent,row,format='current') {
  if(!parent?.venue || event.route!==parent.venue[1] || !row || row[2]!==event.uid) return false;
  const body=event.text,order=parent.order,children=order.children;
  if(format==='v61') {
    const ids=[...body.matchAll(/^受付番号　(GF27-\d{3})$/gm)].map(m=>m[1]);
    return ids.length===1 && ids[0]===row[0] && children.every(c=>body.includes(c.name));
  }
  const header='【GRAND FES 2027　申込控え】';
  const names=[...body.matchAll(/^✅参加者：(.+?)（/gm)].map(m=>m[1]);
  if(body.split('\n')[0]!==header || body.split(header).length!==2 || /受付番号|GF27-/.test(body) ||
     JSON.stringify(body.match(/https?:\/\/\S+/g))!==JSON.stringify(['https://maps.app.goo.gl/zSxYUN3sCygUw4mz6']) ||
     JSON.stringify(names)!==JSON.stringify(children.map(c=>c.name))) return false;
  const included=children.filter(c=>c.ticket!=='none').length,extra=order.extra.arena+order.extra.festival;
  const designs={arena:'A アリーナ',festival:'B フェスティバル'};
  const tickets=children.map(c=>{
    const grade=c.grade==='その他' && c.gradeDetail ? c.gradeDetail : c.grade;
    const gender=c.gender==='その他'?'性別：その他':c.gender;
    return ['✅参加者：'+c.name+'（'+c.kana+'）さん','学年：'+grade+'・'+gender,
      ...(c.school||order.school ? ['練習校：'+(c.school||order.school)] : []),
      'エントリー：'+(c.ticket==='none'?'タオルなし参加券':'タオル付き参加券（'+designs[c.ticket]+'ver）')].join('\n');
  });
  const price=4000*children.length+1000*included+2000*extra;
  const towels=included+extra;
  const parking={確保:'1台分を確保しました😊',キャンセル待ち:'キャンセル待ちです',希望なし:'お申し込みなし',同一家庭の追加枠なし:'同じご家庭でお申し込み済みです'};
  const lines=body.split('\n');
  const includedDesigns=Object.fromEntries(Object.keys(designs).map(k=>[k,children.filter(c=>c.ticket===k).length]));
  const towelDesigns=(label,counts)=>{
    const total=counts.arena+counts.festival,nonzero=Object.keys(designs).filter(k=>counts[k]>0);
    return label+'が'+total+'枚'+(total?'（'+nonzero.map(k=>designs[k]+(nonzero.length===1?'':' '+counts[k]+'枚')).join('／')+'）':'');
  };
  return tickets.every(block=>body.includes(block)) && Number(row[10])===price && lines.includes('金額：￥'+price.toLocaleString('ja-JP')) &&
    row.slice(6,10).reduce((sum,n)=>sum+Number(n),0)===towels &&
    lines.includes('お受け取りいただくタオル：'+(towels?'合計'+towels+'枚':'なし')) &&
    (!towels || lines.includes('内訳⇒'+towelDesigns('参加券に付く分',includedDesigns)+'、'+towelDesigns('追加購入分',order.extra))) &&
    Object.hasOwn(parking,row[3]) && lines.includes('駐車場：'+parking[row[3]]);
}

export function scoreParking(rows,entries) {
  const allocated=rows.filter(r=>r[3]==='確保'),waiters=rows.filter(r=>r[3]==='キャンセル待ち');
  const boundary=entries.get(allocated[179]?.[2])?.acceptedAt;
  const timeOf=row=>entries.get(row[2])?.arrivedAt,storedOf=row=>entries.get(row[2])?.acceptedAt;
  // Forms are timed by Google and LINE orders by the Worker, so arrivedAt alone cannot
  // rank them. Places follow the shared intake order; a Form that arrived before the
  // cutoff may still take an extra place. Only later on both clocks is an overtake.
  const parkingOvertakes=allocated.reduce((pairs,row)=>
    pairs+waiters.filter(w=>timeOf(w)<timeOf(row) && storedOf(w)<storedOf(row)).length,0);
  const extraUnjustifiedParking=allocated.slice(180).filter(row=>!(timeOf(row)<=boundary)).length;
  const missingParkingTimes=[...allocated,...waiters].filter(row=>
    !Number.isSafeInteger(timeOf(row)) || !Number.isSafeInteger(storedOf(row))).length;
  return {parkingOvertakes,extraUnjustifiedParking,missingParkingTimes};
}
