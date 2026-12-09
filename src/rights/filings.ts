import type { Entry, Origin } from "../exchange/delivery.js";
import { id,integer,words } from "./check.js";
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

export type Filing=Grant|Hold|Cancel;

export function filing(item:Entry,received:number):Filing {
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
  throw new Error("unrecognized filing shape");
}

export function reference(row:Filing) {
  return [row.origin.partner,row.kind==="cancel"?row.target:row.kind,row.key].join("/");
}

export function scope(row:Grant|Hold) {
  return [row.film,row.edition,row.district,row.use].join("/");
}
