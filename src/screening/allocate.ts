import { intersects, type Interval, type Policy } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import type { Registry } from "../rights/register.js";
import { LicenceDesk, type DisputeEvidence, type HolderResult, type HoldEvidence } from "./licences.js";
import { requestOrder, resolveSlot, type Booking, type Option, type Programme, type Request } from "./requests.js";

interface Occupancy extends Interval {
  id: string;
  kind: "existing" | "allocated";
}

export interface Attempt {
  choice: string;
  room: string;
  begin: number;
  end?: number;
  code: string;
  holds?: HoldEvidence[];
  holders?: HolderResult[];
  disputes?: DisputeEvidence[];
  conflicts?: Occupancy[];
}

export interface Decision {
  id: string;
  film: string;
  edition: string;
  track: string;
  outcome: "allocated" | "refused" | "received_later";
  selected?: string;
  attempts: Attempt[];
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

function inspect(policy: Policy, occupied: Occupied, desk: LicenceDesk, request: Request, option: Option): Attempt {
  const base = { choice: option.id, room: option.room, begin: option.start };
  const result = resolveSlot(policy, request, option);
  if (!result.ok) return { ...base, code: result.code };
  const slot = result.slot;
  const conflicts = occupied.conflicts(slot.room.id, slot);
  const { holds, holders, disputes } = desk.inspect(request, slot);
  const missing = holders.filter(row => row.reason !== "covered");
  const blocked = missing.some(row => disputes.some(item => item.partner === row.holder && item.state !== "confirmed"))
  const code = conflicts.length ? "room_busy" : holds.length ? "held" :
    missing.length ? blocked ? "rights_disputed" : "rights_missing" : "available";
  return { ...base, end: slot.end, code, conflicts, holds, holders, ...(disputes.length ? { disputes } : {}) };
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
    for (const option of request.choices) {
      const attempt = inspect(policy, occupied, desk, request, option);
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
