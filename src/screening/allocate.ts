import { intersects, type Interval, type Policy } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference } from "../rights/filings.js";
import type { DisputeView } from "../rights/disputes.js";
import type { Origin } from "../exchange/delivery.js";
import type { Registry } from "../rights/register.js";
import { LicenceDesk, type HolderResult, type HoldEvidence } from "./licences.js";
import { requestOrder, resolveSlot, type Booking, type Option, type Programme, type Request, type Slot } from "./requests.js";

interface Occupancy extends Interval {
  id: string;
  kind: "existing" | "allocated";
}

export interface AttemptDisputeOrigin {
  reference: string;
  kind: string;
  version: number;
  received: number;
  begin: number;
  end: number;
  track?: string;
  seats?: number;
  allowance?: number;
  origin: Origin;
}

export interface AttemptDisputeRuling {
  authority: string;
  key: string;
  version: number;
  kind: string;
  status: string;
  received: number;
  reason: string;
  targetSha?: string;
  origin: Origin;
}

export interface AttemptDispute {
  key: string;
  state: DisputeView["state"];
  winnerSha: string | null;
  reason?: string;
  originals: AttemptDisputeOrigin[];
  rulings: AttemptDisputeRuling[];
}

export interface Attempt {
  choice: string;
  room: string;
  begin: number;
  end?: number;
  code: string;
  holds?: HoldEvidence[];
  holders?: HolderResult[];
  conflicts?: Occupancy[];
  disputes?: AttemptDispute[];
}

export interface Decision {
  id: string;
  film: string;
  edition: string;
  track: string;
  outcome: "allocated" | "refused" | "received_later";
  selected?: string;
  attempts: Attempt[];
  /**
   * Dispute citations merged across every candidate of the request, including
   * candidates never evaluated because an earlier one succeeded.  This keeps
   * both disputed originals and the ruling traceable for the whole application.
   */
  disputes?: AttemptDispute[];
}

function originKey(origin: Origin) {
  return [origin.file, origin.start, origin.end, origin.sha].join("/");
}

function mergeDisputeLink(index: Map<string, AttemptDispute>, link: AttemptDispute) {
  const existing = index.get(link.key);
  if (!existing) {
    index.set(link.key, { ...link, originals: [...link.originals], rulings: [...link.rulings] });
    return;
  }
  const originals = new Set(existing.originals.map(item => originKey(item.origin)));
  for (const item of link.originals) {
    const key = originKey(item.origin);
    if (!originals.has(key)) { originals.add(key); existing.originals.push(item); }
  }
  const rulings = new Set(existing.rulings.map(item => originKey(item.origin)));
  for (const item of link.rulings) {
    const key = originKey(item.origin);
    if (!rulings.has(key)) { rulings.add(key); existing.rulings.push(item); }
  }
}

class Occupied {
  private readonly rooms = new Map<string, Occupancy[]>();

  constructor(bookings: readonly Booking[]) {
    for (const booking of bookings) {
      this.add(booking.room, { id: booking.id, kind: "existing", begin: booking.begin, end: booking.end });
    }
  }

  add(room: string, visit: Occupancy) {
    const list = this.rooms.get(room) ?? [];
    list.push(visit);
    this.rooms.set(room, list);
  }

  conflicts(room: string, visit: Interval) {
    return (this.rooms.get(room) ?? []).filter(row => intersects(row, visit))
      .sort((a, b) => a.begin - b.begin || a.end - b.end || order(a.kind, b.kind) || order(a.id, b.id));
  }
}

function disputeLinks(registry: Registry, request: Request, slot: Slot): AttemptDispute[] {
  const location = [request.film, request.edition, slot.room.district, request.use].join("/");
  const links: AttemptDispute[] = [];
  for (const dispute of registry.disputes) {
    const originals: AttemptDisputeOrigin[] = [];
    for (const side of dispute.sides) {
      for (const row of side.rows) {
        if (row.kind === "cancel") continue;
        if ([row.film, row.edition, row.district, row.use].join("/") !== location) continue;
        if (!intersects(row, slot)) continue;
        originals.push({
          reference: reference(row), kind: row.kind, version: row.version, received: row.received,
          begin: row.begin, end: row.end,
          ...(row.kind === "grant"
            ? { track: row.track, seats: row.seats, allowance: row.allowance }
            : {}),
          origin: row.origin,
        });
      }
    }
    if (!originals.length) continue;
    const rulings: AttemptDisputeRuling[] = dispute.rulings.map(record => ({
      authority: record.authority,
      key: record.key ?? "",
      version: record.version ?? 0,
      kind: record.kind,
      status: record.status,
      received: record.received,
      reason: record.reason,
      ...(record.target ? { targetSha: record.target.sha } : {}),
      origin: record.origin,
    }));
    links.push({
      key: dispute.key, state: dispute.state, winnerSha: dispute.winnerSha,
      ...(dispute.reason ? { reason: dispute.reason } : {}),
      originals, rulings,
    });
  }
  return links;
}

function inspect(policy: Policy, occupied: Occupied, desk: LicenceDesk, registry: Registry,
  request: Request, option: Option): Attempt {
  const base = { choice: option.id, room: option.room, begin: option.start };
  const result = resolveSlot(policy, request, option);
  if (!result.ok) return { ...base, code: result.code };
  const slot = result.slot;
  const conflicts = occupied.conflicts(slot.room.id, slot);
  const { holds, holders } = desk.inspect(request, slot);
  const code = conflicts.length ? "room_busy" : holds.length ? "held" :
    holders.some(row => row.reason !== "covered") ? "rights_missing" : "available";
  const disputes = disputeLinks(registry, request, slot);
  return { ...base, end: slot.end, code, conflicts, holds, holders,
    ...(disputes.length ? { disputes } : {}) };
}

function requestDisputes(policy: Policy, registry: Registry, request: Request): AttemptDispute[] {
  const merged = new Map<string, AttemptDispute>();
  for (const option of request.choices) {
    const resolved = resolveSlot(policy, request, option);
    if (!resolved.ok) continue;
    for (const link of disputeLinks(registry, request, resolved.slot)) mergeDisputeLink(merged, link);
  }
  return [...merged.values()];
}

export function allocate(policy: Policy, programme: Programme, registry: Registry, cutoff: number) {
  const occupied = new Occupied(programme.bookings);
  const desk = new LicenceDesk(registry);
  const decisions: Decision[] = [];
  for (const request of programme.requests.slice().sort(requestOrder)) {
    const decision: Decision = { id: request.id, film: request.film, edition: request.edition,
      track: request.track, outcome: "refused", attempts: [] };
    decisions.push(decision);
    if (request.received > cutoff) {
      decision.outcome = "received_later";
      continue;
    }
    const requestLinks = requestDisputes(policy, registry, request);
    if (requestLinks.length) decision.disputes = requestLinks;
    for (const option of request.choices) {
      const attempt = inspect(policy, occupied, desk, registry, request, option);
      decision.attempts.push(attempt);
      if (attempt.code !== "available") continue;
      if (!attempt.holders || attempt.end === undefined) throw new Error("incomplete approved option");
      desk.commit(attempt.holders);
      occupied.add(attempt.room, { id: request.id, kind: "allocated", begin: attempt.begin, end: attempt.end });
      decision.outcome = "allocated";
      decision.selected = option.id;
      break;
    }
  }
  return { decisions, usage: desk.usage() };
}
