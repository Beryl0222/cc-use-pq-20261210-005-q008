import type { Origin } from "../exchange/delivery.js";
import { contains, intersects } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Grant, type Hold } from "../rights/filings.js";
import type { Dispute, Registry } from "../rights/register.js";
import type { Request, Slot } from "./requests.js";

export interface GrantEvidence {
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: Origin;
}

export interface HoldEvidence {
  reference: string;
  version: number;
  origin: Origin;
}

export interface DisputeEvidence {
  partner: string;
  delivery: string;
  state: Dispute["state"];
  confirmed: string | null;
  ruling: { reference: string; action: "confirm" | "revoke"; origin: Origin } | null;
}

export interface HolderResult {
  holder: string;
  reason: "covered" | "missing" | "window" | "seats" | "exhausted";
  candidates: GrantEvidence[];
  selected?: GrantEvidence;
}

function key(film: string, edition: string, district: string, purpose: string) {
  return [film, edition, district, purpose].join("/");
}

function group<T extends Grant | Hold>(rows: readonly T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const location = key(row.film, row.edition, row.district, row.use);
    const current = result.get(location) ?? [];
    current.push(row);
    result.set(location, current);
  }
  return result;
}

function grantOrder(a: Grant, b: Grant) {
  return a.end - b.end || b.begin - a.begin || a.seats - b.seats ||
    order(reference(a), reference(b));
}

export class LicenceDesk {
  private readonly grants: Map<string, Grant[]>;
  private readonly holds: Map<string, Hold[]>;
  private readonly disputes: Dispute[];
  private readonly usages = new Map<string, number>();

  constructor(registry: Registry) {
    this.grants = group(registry.grants);
    this.holds = group(registry.holds);
    this.disputes = registry.disputes;
  }

  private evidence(row: Grant): GrantEvidence {
    const ref = reference(row);
    return {
      holder: row.origin.partner,
      reference: ref,
      version: row.version,
      allowance: row.allowance,
      used: this.usages.get(ref) ?? 0,
      origin: row.origin,
    };
  }

  private holder(rows: Grant[], holder: string, slot: Slot, request: Request): HolderResult {
    const scoped = rows.filter(row => row.origin.partner === holder && row.track === request.track);
    const covering = scoped.filter(row => contains(row, slot));
    const seating = covering.filter(row => row.seats >= request.seats).sort(grantOrder);
    const viable = seating.map(row => this.evidence(row));
    const selected = viable.find(row => row.used < row.allowance);
    const reason = selected ? "covered" : !scoped.length ? "missing" : !covering.length ? "window" :
      !seating.length ? "seats" : "exhausted";
    return { holder, reason, candidates: (viable.length ? viable : covering.length ?
      covering.map(row => this.evidence(row)) : scoped.map(row => this.evidence(row))),
      ...(selected ? { selected } : {}) };
  }

  private disputed(location: string, holder: string, track: string): DisputeEvidence[] {
    return this.disputes.filter(row => row.partner === holder &&
      row.candidates.some(item => item.locations.includes(location) && item.tracks.includes(track)))
      .map(row => {
        const last = row.rulings.at(-1);
        return { partner: row.partner, delivery: row.delivery, state: row.state, confirmed: row.confirmed,
          ruling: last ? { reference: "ruling/" + last.key, action: last.action, origin: last.origin } : null };
      });
  }

  inspect(request: Request, slot: Slot) {
    const location = key(request.film, request.edition, slot.room.district, request.use);
    const available = this.grants.get(location) ?? [];
    const holds = (this.holds.get(location) ?? []).filter(row => intersects(row, slot))
      .map(row => ({ reference: reference(row), version: row.version, origin: row.origin }))
      .sort((a, b) => order(a.reference, b.reference));
    const holders = slot.film.holders.map(holder => this.holder(available, holder, slot, request));
    const disputes = [...new Set(slot.film.holders)].sort(order)
      .flatMap(holder => this.disputed(location, holder, request.track));
    return { holds, holders, disputes };
  }

  commit(holders: HolderResult[]) {
    const selected = holders.map(row => row.selected);
    if (selected.some(row => !row || (this.usages.get(row.reference) ?? 0) !== row.used ||
      row.used >= row.allowance)) {
      throw new Error("licence accounting changed before commitment");
    }
    for (const row of selected) {
      this.usages.set(row!.reference, row!.used + 1);
    }
  }

  usage() {
    return [...this.usages].sort(([a], [b]) => order(a, b))
      .map(([reference, count]) => ({ reference, count }));
  }
}
