import type { Delivery, Origin, Source } from "../exchange/delivery.js";
import { distinct,order } from "./check.js";
import { findEdition,type Policy } from "./catalogue.js";
import { filing,reference,scope,type Filing,type Grant,type Hold } from "./filings.js";
import { isRulingControlRow, resolveDisputes } from "./disputes.js";

interface Reported {
  file:string; partner:string|null; delivery:string|null; received:number|null;
  start:number;end:number;sha:string;
  status:"received"|"repeat"|"competing"|"unclosed"|"unknown_partner";
  faults:Delivery["faults"];
}

function receive(policy:Policy,files:Source[],cutoff:number) {
  distinct(files.map(row=>row.label),"source label");
  const known=new Set(policy.partners);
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
  for (const next of grouped.values()) {
    if (next.some(row=>row.delivery.sha!==next[0].delivery.sha)) {
      for (const row of next) row.note.status="competing";
      continue;
    }
    const [first,...rest]=next;
    first.note.status="received";
    valid.push(first.delivery);
    for (const row of rest) row.note.status="repeat";
  }
  return {all,valid,loose:sorted.flatMap(row=>row.faults.length?[{file:row.label,faults:row.faults}]:[])};
}

export interface Disposition {
  ref:string|null;
  received:number;
  origin:Origin;
  prior?:Origin;
  outcome:string;
  detail?:string;
}

function qualified(policy:Policy,deliveries:Delivery[]) {
  const decisions:Disposition[]=[];
  const rows:Filing[]=[];
  const areas=new Set(policy.rooms.map(room=>room.district));
  for (const delivery of deliveries) for (const row of delivery.entries) {
    if (isRulingControlRow(row.cells)) continue;
    const minute=delivery.header!.received;
    let value:Filing|null=null;
    try {
      value=filing(row,minute);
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
      decisions.push({ref:value?reference(value):null,received:minute,origin:row.origin,outcome:"refused",detail:e.message});
    }
  }
  rows.sort((a,b)=>a.received-b.received||a.version-b.version||order(reference(a),reference(b))||
    order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  return {rows,decisions};
}

interface Position {
  last:Filing;
  live:Grant|Hold|null;
  originalScope:string;
}

function attempt(row:Filing) {
  return [reference(row),row.received,row.version].join("/");
}

function contests(entries:Filing[]) {
  const result=new Map<string,Set<string>>();
  for (const row of entries) {
    const key=attempt(row);
    const values=result.get(key)??new Set();
    values.add(row.origin.sha);
    result.set(key,values);
  }
  return result;
}

export function replay(policy:Policy,files:Source[],cutoff:number) {
  const received=receive(policy,files,cutoff);
  const disputes=resolveDisputes(policy,files,cutoff);
  // A ruling only ever selects the exact sealed fingerprint it cites; the
  // winning delivery joins the ordinary revision pipeline.  Open or
  // contradictory disputes contribute no filings at all.
  const admissible=[...received.valid,...disputes.winners.values()];
  const {rows,decisions}=qualified(policy,admissible);
  const races=contests(rows);
  const state=new Map<string,Position>();
  for (const row of rows) {
    const ref=reference(row);
    const before=state.get(ref);
    const detail={ref,received:row.received,origin:row.origin,...(before?{prior:before.last.origin}:{})};
    let outcome:string;
    if (races.get(attempt(row))!.size>1) outcome="conflict";
    else if (before && row.version<=before.last.version) {
      outcome=row.version===before.last.version&&row.origin.sha===before.last.origin.sha?"duplicate":"stale";
    } else if (row.version!==(before?.last.version??0)+1) outcome="gap";
    else if (row.kind==="cancel" && !before?.live) outcome="missing_target";
    else if (row.kind!=="cancel" && before && before.originalScope!==scope(row)) outcome="changed_scope";
    else {
      outcome=row.kind==="cancel"?"cancelled":before?"revised":"applied";
      state.set(ref,{last:row,live:row.kind==="cancel"?null:row,
        originalScope:before?.originalScope??scope(row as Grant|Hold)});
    }
    decisions.push({...detail,outcome});
  }
  decisions.sort((a,b)=>a.received-b.received||order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  const current=[...state.values()].flatMap(row=>row.live?[row.live]:[]);
  return {sources:received.all,loose:received.loose,decisions,
    grants:current.filter((row):row is Grant=>row.kind==="grant"),
    holds:current.filter((row):row is Hold=>row.kind==="hold"),
    disputes:disputes.views, rulings:disputes.rulings};
}

export type Registry=ReturnType<typeof replay>;
