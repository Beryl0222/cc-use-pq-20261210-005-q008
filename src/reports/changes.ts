import { order } from "../rights/check.js";
import type { Decision } from "../screening/allocate.js";
import { intakeChanges } from "./intake.js";
import { fingerprint, readSeal, type Report } from "./archive.js";

function location(value: Decision | undefined) {
  const chosen = value?.attempts.find(row => row.choice === value.selected);
  return chosen ? { room: chosen.room, begin: chosen.begin, end: chosen.end } : null;
}

function disambig(before: Decision, after: Decision) {
  if (before.outcome !== after.outcome) return "outcome";
  if (before.film !== after.film || before.edition !== after.edition || before.track !== after.track) {
    return "material";
  }
  if (fingerprint(location(before)) !== fingerprint(location(after))) return "slot";
  return "evidence";
}

function disputeChanges(before: Report, after: Report) {
  const key = (row: Report["disputes"][number]) => row.partner + "/" + row.delivery;
  const oldRows = new Map(before.disputes.map(row => [key(row), row]));
  const newRows = new Map(after.disputes.map(row => [key(row), row]));
  const keys = [...new Set([...oldRows.keys(), ...newRows.keys()])].sort(order);
  return keys.flatMap(name => {
    const a = oldRows.get(name);
    const b = newRows.get(name);
    if (fingerprint(a ?? null) === fingerprint(b ?? null)) return [];
    const summary = (row: Report["disputes"][number] | undefined) => row
      ? { state: row.state, confirmed: row.confirmed } : null;
    return [{ receipt: name, before: summary(a), after: summary(b) }];
  });
}

export async function compare(beforePath: string, afterPath: string) {
  const [before, after] = await Promise.all([readSeal(beforePath), readSeal(afterPath)]);
  if (before.report.festival !== after.report.festival) throw new Error("reports belong to different festivals");
  if (before.report.cutoff > after.report.cutoff) throw new Error("reports are not in receipt order");
  const earlier = new Map(before.report.screenings.map(item => [item.id, item]));
  const later = new Map(after.report.screenings.map(item => [item.id, item]));
  const ids = new Set([...earlier.keys(), ...later.keys()]);
  const screenings = [];
  for (const id of [...ids].sort(order)) {
    const a = earlier.get(id);
    const b = later.get(id);
    if (a && b && fingerprint(a) === fingerprint(b)) continue;
    screenings.push({
      id,
      change: !a ? "added" : !b ? "removed" : disambig(a, b),
      before: a ? { outcome: a.outcome, slot: location(a), choices: a.attempts.map(row => row.code) } : null,
      after: b ? { outcome: b.outcome, slot: location(b), choices: b.attempts.map(row => row.code) } : null,
    });
  }
  const oldUsed = new Map(before.report.usage.map(row => [row.reference, row.count]));
  const newUsed = new Map(after.report.usage.map(row => [row.reference, row.count]));
  const grantIds = new Set([...oldUsed.keys(), ...newUsed.keys()]);
  const licenceUsage = [];
  for (const reference of [...grantIds].sort(order)) {
    const oldCount = oldUsed.get(reference) ?? 0;
    const newCount = newUsed.get(reference) ?? 0;
    if (oldCount !== newCount) licenceUsage.push({ reference, before: oldCount, after: newCount });
  }
  return {
    from: { checksum: before.checksum, cutoff: before.report.cutoff },
    to: { checksum: after.checksum, cutoff: after.report.cutoff },
    policyChanged: before.report.inputs.policy !== after.report.inputs.policy,
    programmeChanged: before.report.inputs.programme !== after.report.inputs.programme,
    screenings,
    licenceUsage,
    disputes: disputeChanges(before.report, after.report),
    intake: intakeChanges(before.report, after.report),
  };
}
