import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { digest, RECORD_LIMIT } from "../exchange/csv.js";
import type { Origin } from "../exchange/delivery.js";
import { manifest, readJSON } from "../exchange/files.js";
import { checksum, id, integer, obj, order } from "../rights/check.js";
import type { Decision } from "../screening/allocate.js";
import { getDecision, type Report } from "./archive.js";

function originIdentity(value: unknown): Origin {
  const source = obj(value, "citation");
  const start = integer(source.start, "citation start", 0, 32 * 1024 * 1024 - 1);
  return {
    file: id(source.file, "citation source"),
    delivery: id(source.delivery, "citation delivery"),
    partner: id(source.partner, "citation partner"),
    start,
    end: integer(source.end, "citation end", start + 1, Math.min(start + RECORD_LIMIT, 32 * 1024 * 1024)),
    sha: checksum(source.sha, "citation digest"),
  };
}

function addOrigins(found: Map<string, Origin>, values: readonly Origin[]) {
  for (const value of values) {
    const origin = originIdentity(value);
    const key = [origin.file, origin.start, origin.end, origin.sha].join("/");
    found.set(key, origin);
  }
}

function rulingOrigins(report: Report, partner: string, delivery: string) {
  const found = new Map<string, Origin>();
  for (const dispute of report.disputes) {
    if (dispute.partner !== partner || dispute.delivery !== delivery) continue;
    for (const candidate of dispute.candidates) addOrigins(found, candidate.origins);
    for (const ruling of dispute.rulings) {
      addOrigins(found, [ruling.origin]);
      const ruled = dispute.candidates.find(row => row.sha === ruling.digest);
      if (ruled?.origin) addOrigins(found, [ruled.origin]);
    }
  }
  return found;
}

function decisionOrigins(decision: Decision) {
  const found = new Map<string, Origin>();
  for (const attempt of decision.attempts) {
    const cited = [
      ...(attempt.holds ?? []).map(row => row.origin),
      ...(attempt.holders ?? []).flatMap(row => row.candidates.map(item => item.origin)),
      ...(attempt.disputes ?? []).flatMap(row => row.ruling ? [row.ruling.origin] : []),
    ];
    for (const value of cited) {
      const origin = originIdentity(value);
      const key = [origin.file, origin.start, origin.end, origin.sha].join("/");
      found.set(key, origin);
    }
  }
  return [...found.values()].sort((a, b) => order(a.file, b.file) || a.start - b.start);
}

async function readEvidence(path: string, origins: Origin[], expected: Report["inputs"]["files"][number]) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    const originalLength = integer(expected.length, "issued byte count", 0, 32 * 1024 * 1024);
    if (!before.isFile() || BigInt(originalLength) !== before.size) throw new Error("citation source length changed");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== checksum(expected.sha, "issued file digest")) {
      throw new Error("citation source digest changed");
    }
    const results = [];
    for (const origin of origins) {
      if (origin.end > originalLength) throw new Error("citation outside issued source");
      const bytes = Buffer.alloc(origin.end - origin.start);
      let read = 0;
      while (read < bytes.length) {
        const block = await file.read(bytes, read, bytes.length - read, origin.start + read);
        if (!block.bytesRead) throw new Error("citation source ended during read");
        read += block.bytesRead;
      }
      if (digest(bytes) !== origin.sha) throw new Error("citation row digest changed");
      results.push({ ...origin, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error("citation source changed during read");
    }
    return results;
  } finally {
    await file.close();
  }
}

export async function evidence(reportPath: string, manifestPath: string, request: string,
  disputed?: { partner: string; delivery: string }) {
  const { sealed, decision } = await getDecision(reportPath, request);
  const catalog = manifest(await readJSON(manifestPath, 96 * 1024));
  const root = await realpath(dirname(manifestPath));
  const inputs = new Map(catalog.map(row => [row.label, row.file]));
  const inventory = new Map(sealed.report.inputs.files.map(row => [row.label, row]));
  const byFile = new Map<string, Origin[]>();
  const cited = disputed
    ? [...rulingOrigins(sealed.report, disputed.partner, disputed.delivery).values()]
    : [...decisionOrigins(decision)];
  for (const origin of cited) {
    const group = byFile.get(origin.file) ?? [];
    group.push(origin);
    byFile.set(origin.file, group);
  }
  const records = [];
  for (const [label, group] of byFile) {
    const name = inputs.get(label);
    const expected = inventory.get(label);
    if (!name || !expected) throw new Error("citation file absent from manifest or report");
    const path = await realpath(join(root, name));
    const locator = relative(root, path);
    if (!locator || locator === ".." || locator.startsWith("../") || isAbsolute(locator)) {
      throw new Error("citation file resolved outside manifest directory");
    }
    records.push(...await readEvidence(path, group, expected));
  }
  const disputes = disputed
    ? sealed.report.disputes.filter(row => row.partner === disputed.partner && row.delivery === disputed.delivery)
    : [];
  return { checksum: sealed.checksum, decision, disputes, records };
}
