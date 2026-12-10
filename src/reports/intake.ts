import { order } from "../rights/check.js";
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
      const disputed = (attempt.disputes ?? []).flatMap(block =>
        block.originals.filter(item => matches(item.origin)).map(item => ({
          reference: item.reference, state: block.state, winnerSha: block.winnerSha, dispute: block.key,
        })));
      const rulings = (attempt.disputes ?? []).flatMap(block =>
        block.rulings.filter(record => matches(record.origin)).map(record => ({
          authority: record.authority, key: record.key, version: record.version,
          kind: record.kind, status: record.status, dispute: block.key,
        })));
      if (holds.length || reviewed.length || selected.length || disputed.length || rulings.length) {
        usages.push({
          choice: attempt.choice, state: attempt.code, holds, reviewed, selected,
          ...(disputed.length ? { disputed } : {}),
          ...(rulings.length ? { rulings } : {}),
        });
      }
    }
    if (usages.length) results.push({ request: screening.id, outcome: screening.outcome, usages });
  }
  return results;
}

export async function inspectIntake(path: string, partner: string, delivery: string) {
  const { checksum, report } = await readSeal(path);
  const { receipts, findings } = findReceipt(report, partner, delivery);
  if (!receipts.length && !findings.length) throw new Error("receipt absent from report");
  const dispute = report.disputes.find(row => row.key === partner + "/" + delivery) ?? null;
  const rulings = report.rulings
    .filter(row => row.authority === partner && row.origin.delivery === delivery)
    .sort((a, b) => a.received - b.received || order(a.origin.file, b.origin.file) || a.origin.start - b.origin.start);
  return {
    checksum,
    partner,
    delivery,
    cutoff: report.cutoff,
    receipts,
    findings,
    dispute,
    rulings,
    filings: listFilings(report, partner, delivery),
    screenings: affectedScreenings(report, partner, delivery),
  };
}
