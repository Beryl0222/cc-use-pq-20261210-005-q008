import { order } from "../rights/check.js";
import type { Origin } from "../exchange/delivery.js";
import { fingerprint, readSeal, type Report } from "./archive.js";

function receiptIdentities(report: Report) {
  const groups = new Map<string, Report["deliveries"]>();
  for (const row of report.deliveries) {
    if (!row.partner || !row.delivery) continue;
    const key = row.partner + "/" + row.delivery;
    const receipts = groups.get(key) ?? [];
    receipts.push(row);
    groups.set(key, receipts);
  }
  return groups;
}

export function intakeChanges(before: Report, after: Report) {
  const oldReceipts = receiptIdentities(before);
  const currentReceipts = receiptIdentities(after);
  const keys = [...new Set([...oldReceipts.keys(), ...currentReceipts.keys()])].sort(order);
  return keys.flatMap(key => {
    const previous = oldReceipts.get(key) ?? [];
    const latest = currentReceipts.get(key) ?? [];
    if (fingerprint(previous) === fingerprint(latest)) return [];
    const summary = (rows: Report["deliveries"]) => rows.map(row => ({
      state: row.status, file: row.file, sha: row.sha, begin: row.start, end: row.end,
    }));
    return [{ receipt: key, previous: summary(previous), latest: summary(latest) }];
  });
}

function disputesFor(report: Report, partner: string, delivery: string) {
  return report.disputes.filter(row => row.partner === partner && row.delivery === delivery);
}

function citation(origin: Origin) {
  return { file: origin.file, partner: origin.partner, delivery: origin.delivery,
    start: origin.start, end: origin.end, sha: origin.sha };
}

function disputeReport(row: Report["disputes"][number]) {
  return {
    ...row,
    candidates: row.candidates.map(item => ({
      file: item.file, partner: item.partner, delivery: item.delivery, received: item.received,
      start: item.start, end: item.end, sha: item.sha, origin: item.origin ? citation(item.origin) : null,
      origins: item.origins.map(citation), locations: item.locations, tracks: item.tracks,
    })),
    rulings: row.rulings.map(item => ({ ...item, origin: citation(item.origin) })),
  };
}

function findReceipt(report: Report, partner: string, delivery: string) {
  const receipts = report.deliveries.filter(row => row.partner === partner && row.delivery === delivery);
  const findings = report.handovers.flatMap(file => file.findings
    .filter(row => row.partner === partner && row.delivery === delivery)
    .map(row => ({ file: file.file, attached: file.attached, ...row })));
  return { receipts, findings };
}

function listFilings(report: Report, partner: string, delivery: string) {
  return report.filings.filter(row => row.origin.partner === partner && row.origin.delivery === delivery)
    .sort((a, b) => a.received - b.received || order(a.origin.file, b.origin.file) || a.origin.start - b.origin.start);
}

function affectedScreenings(report: Report, partner: string, delivery: string) {
  const results = [];
  for (const screening of report.screenings) {
    const usages = [];
    for (const attempt of screening.attempts) {
      const matches = (origin: { partner: string; delivery: string }) =>
        origin.partner === partner && origin.delivery === delivery;
      const holds = (attempt.holds ?? []).filter(row => matches(row.origin)).map(row => row.reference);
      const reviewed = (attempt.holders ?? []).flatMap(row => row.candidates.filter(item => matches(item.origin))
        .map(item => item.reference));
      const selected = screening.selected !== attempt.choice ? [] : (attempt.holders ?? [])
        .flatMap(row => row.selected && matches(row.selected.origin) ? [row.selected.reference] : []);
      const dispute = (attempt.disputes ?? []).filter(row => matches(row)).map(row => row.delivery);
      if (holds.length || reviewed.length || selected.length || dispute.length) {
        usages.push({ choice: attempt.choice, state: attempt.code, holds, reviewed, selected, disputes: dispute });
      }
    }
    if (usages.length) results.push({ request: screening.id, outcome: screening.outcome, usages });
  }
  return results;
}

export async function inspectIntake(path: string, partner: string, delivery: string) {
  const { checksum, report } = await readSeal(path);
  const { receipts, findings } = findReceipt(report, partner, delivery);
  const disputes = disputesFor(report, partner, delivery);
  if (!receipts.length && !findings.length && !disputes.length) throw new Error("receipt absent from report");
  return {
    checksum,
    partner,
    delivery,
    cutoff: report.cutoff,
    receipts,
    findings,
    disputes: disputes.map(disputeReport),
    filings: listFilings(report, partner, delivery),
    screenings: affectedScreenings(report, partner, delivery),
  };
}
