import type { Entry, Origin } from "../exchange/delivery.js";
import { checksum,id,integer,words } from "./check.js";
import { interval,use,type Interval,type Use } from "./catalogue.js";

interface Revision {
  key:string;
  version:number;
  received:number;
  origin:Origin;
}

export interface Grant extends Revision,Interval {
  kind:"grant";
  film:string;
  edition:string;
  district:string;
  track:string;
  use:Use;
  seats:number;
  allowance:number;
  note:string;
}

export interface Hold extends Revision,Interval {
  kind:"hold";
  film:string;
  edition:string;
  district:string;
  use:Use;
  note:string;
}

export interface Cancel extends Revision {
  kind:"cancel";
  target:"grant"|"hold";
  reason:string;
}

export interface RulingTarget {
  partner:string;
  delivery:string;
  digest:string|null;
}

/**
 * An adjudicator's notice about one disputed receipt. A confirmation names the
 * exact original bytes that are authoritative; a revocation withdraws the
 * ruling with the same key for that receipt.
 */
export interface Ruling extends Revision {
  kind:"ruling";
  action:"confirm"|"revoke";
  target:RulingTarget;
  note:string;
}

export type Filing=Grant|Hold|Cancel;
export type Notice=Filing|Ruling;

export function filing(item:Entry,received:number):Notice {
  const [kind,key,version,...cells]=item.cells;
  const base={key:id(key,"filing id"),version:integer(version,"version",1,99999),origin:item.origin,received};
  if (kind==="GRANT"&&cells.length===10) {
    const [film,edition,district,track,purpose,begin,end,seats,allowance,note]=cells;
    return {...base,kind:"grant",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      track:id(track,"track"),use:use(purpose),...interval(begin,end),seats:integer(seats,"seats",1,10000),
      allowance:integer(allowance,"allowance",1,999),note:words(note,"reason")};
  }
  if (kind==="HOLD"&&cells.length===7) {
    const [film,edition,district,purpose,begin,end,note]=cells;
    return {...base,kind:"hold",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      use:use(purpose),...interval(begin,end),note:words(note,"reason")};
  }
  if (kind==="CANCEL"&&cells.length===2) {
    const [target,reason]=cells;
    if (target!=="grant"&&target!=="hold") throw new Error("unrecognized cancellation target");
    return {...base,kind:"cancel",target,reason:words(reason,"reason")};
  }
  if (kind==="RULING"&&cells.length===2) {
    const [action,note]=cells;
    if (action!=="revoke") throw new Error("unrecognized ruling action");
    return {...base,kind:"ruling",action,target:{partner:base.origin.partner,delivery:base.key,digest:null},
      note:words(note,"reason")};
  }
  if (kind==="RULING"&&cells.length===3&&(cells[0]==="confirm"||cells[0]==="revoke")) {
    const [action,detail,note]=cells;
    const parts=detail.split("/");
    if (parts.length!==3) throw new Error("ruling must name one original");
    const [partner,delivery,digest]=parts;
    return {...base,kind:"ruling",action,target:{partner:id(partner,"ruling partner"),
      delivery:id(delivery,"ruling delivery"),digest:checksum(digest,"ruling digest")},
      note:words(note,"reason")};
  }
  throw new Error("unrecognized filing shape");
}

export function reference(row:Notice) {
  return [row.origin.partner,row.kind==="cancel"?row.target:row.kind,row.key].join("/");
}

export function scope(row:Grant|Hold) {
  return [row.film,row.edition,row.district,row.use].join("/");
}
