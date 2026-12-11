import type { Delivery, Origin, Source } from "../exchange/delivery.js";
import { distinct,order } from "./check.js";
import { findEdition,type Policy } from "./catalogue.js";
import { filing,reference,scope,type Filing,type Grant,type Hold,type Notice,type Ruling } from "./filings.js";

export type ReceiptState="received"|"repeat"|"competing"|"confirmed"|"overruled"|"unclosed"|"unknown_partner";

export interface Reported {
  file:string; partner:string|null; delivery:string|null; received:number|null;
  start:number;end:number;sha:string;
  status:ReceiptState;
  faults:Delivery["faults"];
}

export interface DisputeCandidate {
  file:string; partner:string; delivery:string;
  start:number; end:number; sha:string; received:number;
  origin:Origin|null;
  origins:Origin[];
  locations:string[];
  tracks:string[];
}

export interface DisputeRuling {
  key:string; version:number; received:number;
  action:"confirm"|"revoke"; digest:string|null;
  origin:Origin; outcome:string;
}

export interface Dispute {
  partner:string; delivery:string;
  state:"open"|"conflict"|"confirmed";
  confirmed:string|null;
  candidates:DisputeCandidate[];
  rulings:DisputeRuling[];
}

interface Grouped {
  key:string;
  partner:string;
  delivery:string;
  rows:{note:Reported;delivery:Delivery}[];
}

export interface Received {
  all:Reported[];
  valid:Delivery[];
  disputing:Grouped[];
  loose:{file:string;faults:Delivery["faults"]}[];
}

function receive(policy:Policy,files:Source[],cutoff:number):Received {
  distinct(files.map(row=>row.label),"source label");
  const known=new Set([...policy.partners,...policy.adjudicators]);
  const all:Reported[]=[];
  const grouped=new Map<string,{note:Reported;delivery:Delivery}[]>();
  const sorted=files.slice().sort((a,b)=>order(a.label,b.label));
  for (const file of sorted) for (const delivery of file.deliveries) {
    const h=delivery.header;
    if (h&&h.received>cutoff) continue;
    const note:Reported={file:file.label,partner:h?.partner??null,delivery:h?.id??null,received:h?.received??null,
      start:delivery.start,end:delivery.end,sha:delivery.sha,status:"unclosed",faults:delivery.faults};
    all.push(note);
    if (!h||!delivery.valid) continue;
    if (!known.has(h.partner)) {
      note.status="unknown_partner";
      continue;
    }
    const key=h.partner+"/"+h.id;
    const found=grouped.get(key)??[];
    found.push({note,delivery});
    grouped.set(key,found);
  }
  const valid:Delivery[]=[];
  const disputing:Grouped[]=[];
  for (const [key,next] of grouped) {
    if (new Set(next.map(row=>row.delivery.sha)).size>1) {
      for (const row of next) row.note.status="competing";
      disputing.push({key,partner:next[0].delivery.header!.partner,delivery:next[0].delivery.header!.id,rows:next});
      continue;
    }
    const [first,...rest]=next;
    first.note.status="received";
    valid.push(first.delivery);
    for (const row of rest) row.note.status="repeat";
  }
  return {all,valid,disputing,loose:sorted.flatMap(row=>row.faults.length?[{file:row.label,faults:row.faults}]:[])};
}

export interface Disposition {
  ref:string|null;
  received:number;
  origin:Origin;
  prior?:Origin;
  outcome:string;
  detail?:string;
}

interface NoticeRow {row:Ruling;origin:Origin;sender:string}

function qualified(policy:Policy,deliveries:Delivery[]) {
  const decisions:Disposition[]=[];
  const rows:Filing[]=[];
  const notices:NoticeRow[]=[];
  const areas=new Set(policy.rooms.map(room=>room.district));
  for (const delivery of deliveries) for (const row of delivery.entries) {
    const minute=delivery.header!.received;
    let value:Notice;
    try {
      value=filing(row,minute);
    } catch(e) {
      if (!(e instanceof Error)) throw e;
      decisions.push({ref:null,received:minute,origin:row.origin,outcome:"refused",detail:e.message});
      continue;
    }
    if (value.kind==="ruling") {
      notices.push({row:value,origin:row.origin,sender:delivery.header!.partner});
      continue;
    }
    try {
      if (value.kind!=="cancel") {
        const material=findEdition(policy,value.film,value.edition);
        if (!material || !material.film.holders.includes(value.origin.partner)) {
          throw new Error("partner cannot file for this edition");
        }
        if (!areas.has(value.district)) throw new Error("district is unregistered");
        if (value.kind==="grant"&&!material.edition.tracks.includes(value.track)) throw new Error("edition has no such track");
      }
      rows.push(value);
    } catch(e) {
      if (!(e instanceof Error)) throw e;
      decisions.push({ref:reference(value),received:minute,origin:row.origin,outcome:"refused",detail:e.message});
    }
  }
  rows.sort((a,b)=>a.received-b.received||a.version-b.version||order(reference(a),reference(b))||
    order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  return {rows,decisions,notices};
}

interface Position {
  last:Filing;
  live:Grant|Hold|null;
  originalScope:string;
}

function attempt(row:Notice) {
  return [reference(row),row.received,row.version].join("/");
}

function contests(entries:Notice[]) {
  const result=new Map<string,Set<string>>();
  for (const row of entries) {
    const key=attempt(row);
    const values=result.get(key)??new Set();
    values.add(row.origin.sha);
    result.set(key,values);
  }
  return result;
}

function shape(delivery:Delivery) {
  const locations=new Set<string>();
  const tracks=new Set<string>();
  const minute=delivery.header!.received;
  for (const entry of delivery.entries) {
    try {
      const row=filing(entry,minute);
      if (row.kind==="grant"||row.kind==="hold") {
        locations.add(scope(row));
        if (row.kind==="grant") tracks.add(row.track);
      }
    } catch {
      // A candidate original that cannot be parsed simply has no schedulable scope.
    }
  }
  return {locations:[...locations].sort(order),tracks:[...tracks].sort(order)};
}

function describe(delivery:Delivery,received:number):DisputeCandidate {
  return {file:delivery.label,partner:delivery.header!.partner,delivery:delivery.header!.id,
    start:delivery.start,end:delivery.end,sha:delivery.sha,received,
    origin:delivery.open,origins:[...(delivery.open?[delivery.open]:[]),...delivery.entries.map(row=>row.origin)],
    ...shape(delivery)};
}

function candidatesOf(group:Grouped) {
  const byDigest=new Map<string,{delivery:Delivery;received:number}>();
  for (const row of group.rows) {
    const prior=byDigest.get(row.delivery.sha);
    if (!prior||row.delivery.header!.received<prior.received) {
      byDigest.set(row.delivery.sha,{delivery:row.delivery,received:row.delivery.header!.received});
    }
  }
  return [...byDigest.values()].sort((a,b)=>order(a.delivery.sha,b.delivery.sha)||
    order(a.delivery.label,b.delivery.label)||a.delivery.start-b.delivery.start)
    .map(item=>describe(item.delivery,item.received));
}

interface Resolved {
  dispute:Dispute;
  winner:Delivery|null;
}

function resolve(policy:Policy,disputes:Grouped[],notices:NoticeRow[],cutoff:number,
  decisions:Disposition[],used:Set<NoticeRow>):Resolved[] {
  const adjudicators=new Set(policy.adjudicators);
  return disputes.map(group=>{
    const candidates=candidatesOf(group);
    const history:DisputeRuling[]=[];
    let state:Dispute["state"]="open";
    let settled:string|null=null;
    const relevant=notices.filter(row=>row.row.target.partner===group.partner&&
      row.row.target.delivery===group.delivery&&row.row.received<=cutoff).sort((a,b)=>
      a.row.received-b.row.received||a.row.version-b.row.version||
      order(reference(a.row),reference(b.row))||order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
    const known=(minute:number)=>new Set(candidates.filter(row=>row.received<=minute).map(row=>row.sha));
    const eligible=(notice:NoticeRow)=>adjudicators.has(notice.sender)&&
      !!notice.row.target.digest&&known(notice.row.received).has(notice.row.target.digest);
    const describe=(row:Ruling):DisputeRuling=>({key:row.key,version:row.version,received:row.received,
      action:row.action,digest:row.target.digest,origin:row.origin,outcome:"pending"});
    const attemptOf=(row:Ruling)=>[reference(row),row.received,row.version].join("/");
    const contested=new Set<string>();
    for (const notice of relevant) {
      const row=notice.row;
      if (new Set(relevant.filter(item=>eligible(item)&&item.row.action==="confirm"&&
        item.row.received===row.received&&item.row.version===row.version)
        .map(item=>item.row.target.digest)).size>1) contested.add(attemptOf(row));
    }
    for (const notice of relevant) {
      const row=notice.row;
      used.add(notice);
      const sameKey=history.filter(item=>item.key===row.key);
      const prior=sameKey.at(-1)??null;
      const details:Disposition={ref:reference(row),received:row.received,origin:notice.origin,
        outcome:"pending",...(prior?{prior:prior.origin}:{})};
      let outcome:string;
      if (!adjudicators.has(notice.sender)) {
        outcome="unauthorized";
        details.detail="sender cannot rule on this receipt";
      } else if (row.action==="confirm"&&row.target.digest&&!known(row.received).has(row.target.digest)) {
        outcome="unmatched";
        details.detail="confirmed bytes are not among the originals received by then";
      } else if (row.action==="revoke"&&!prior) {
        outcome="missing_target";
        details.detail="no ruling for this receipt to revoke";
      } else if (row.action==="revoke"&&row.target.digest&&!known(row.received).has(row.target.digest)) {
        outcome="unmatched";
        details.detail="revoked bytes are not among the originals received by then";
      } else if (row.action==="revoke"&&row.target.digest&&row.target.digest!==settled) {
        outcome="unmatched";
        details.detail="revocation does not match the standing confirmation";
      } else if (contested.has(attemptOf(row))) {
        outcome="conflict";
        details.detail="simultaneous rulings for this version disagree";
        if (settled) {
          settled=null;
          state="conflict";
        }
        const entry=describe(row);
        entry.outcome=outcome;
        history.push(entry);
      } else if (prior&&row.version===prior.version&&row.action===prior.action&&
        row.target.digest===prior.digest) {
        outcome="duplicate";
      } else if (prior&&row.version<=prior.version) {
        outcome="stale";
      } else if (row.version!==(prior?.version??0)+1) {
        outcome="gap";
      } else {
        if (row.action==="confirm") {
          outcome="confirmed";
          settled=row.target.digest;
          state="confirmed";
        } else {
          outcome="revoked";
          settled=null;
          state="conflict";
        }
        const entry=describe(row);
        entry.outcome=outcome;
        history.push(entry);
      }
      decisions.push({...details,outcome});
    }
    let winner:Delivery|null=null;
    if (settled) winner=group.rows.find(row=>row.delivery.sha===settled)?.delivery??null;
    return {dispute:{partner:group.partner,delivery:group.delivery,state,confirmed:settled,
      candidates,rulings:history},winner};
  });
}

export interface Registry {
  sources:Reported[];
  loose:{file:string;faults:Delivery["faults"]}[];
  decisions:Disposition[];
  disputes:Dispute[];
  grants:Grant[];
  holds:Hold[];
}

export function replay(policy:Policy,files:Source[],cutoff:number):Registry {
  const received=receive(policy,files,cutoff);
  const {rows,decisions,notices}=qualified(policy,received.valid);
  const used=new Set<NoticeRow>();
  const resolved=resolve(policy,received.disputing,notices,cutoff,decisions,used);
  for (const notice of notices) {
    if (used.has(notice)||notice.row.received>cutoff) continue;
    decisions.push({ref:reference(notice.row),received:notice.row.received,origin:notice.origin,
      outcome:"unmatched",detail:"no disputed receipt matches this ruling"});
  }
  const verdict=new Map(resolved.map(item=>[item.dispute.partner+"/"+item.dispute.delivery,item.dispute]));
  for (const note of received.all) {
    if (note.status!=="competing"||!note.partner||!note.delivery) continue;
    const item=verdict.get(note.partner+"/"+note.delivery);
    if (item?.state==="confirmed") note.status=note.sha===item.confirmed?"confirmed":"overruled";
  }
  const admitted=resolved.flatMap(item=>item.winner?[item.winner]:[]);
  const effective=qualified(policy,admitted);
  decisions.push(...effective.decisions);
  const all=rows.concat(effective.rows).sort((a,b)=>a.received-b.received||a.version-b.version||
    order(reference(a),reference(b))||order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  const races=contests(all);
  const state=new Map<string,Position>();
  for (const row of all) {
    const ref=reference(row);
    const before=state.get(ref);
    const detail={ref,received:row.received,origin:row.origin,...(before?{prior:before.last.origin}:{})};
    let outcome:string;
    if (races.get(attempt(row))!.size>1) outcome="conflict";
    else if (before&&row.version<=before.last.version) {
      outcome=row.version===before.last.version&&row.origin.sha===before.last.origin.sha?"duplicate":"stale";
    } else if (row.version!==(before?.last.version??0)+1) outcome="gap";
    else if (row.kind==="cancel"&&!before?.live) outcome="missing_target";
    else if (row.kind!=="cancel"&&before&&before.originalScope!==scope(row)) outcome="changed_scope";
    else {
      outcome=row.kind==="cancel"?"cancelled":before?"revised":"applied";
      state.set(ref,{last:row,live:row.kind==="cancel"?null:row,
        originalScope:before?.originalScope??scope(row as Grant|Hold)});
    }
    decisions.push({...detail,outcome});
  }
  decisions.sort((a,b)=>a.received-b.received||order(a.origin.file??"",b.origin.file??"")||
    (a.origin.start??0)-(b.origin.start??0)||order(a.ref??"",b.ref??""));
  const current=[...state.values()].flatMap(row=>row.live?[row.live]:[]);
  return {sources:received.all,loose:received.loose,decisions,
    disputes:resolved.map(item=>item.dispute),
    grants:current.filter((row):row is Grant=>row.kind==="grant"),
    holds:current.filter((row):row is Hold=>row.kind==="hold")};
}
