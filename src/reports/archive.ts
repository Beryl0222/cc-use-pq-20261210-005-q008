import { digest } from "../exchange/csv.js";
import type { Source } from "../exchange/delivery.js";
import { loadExchange, publish, readJSON } from "../exchange/files.js";
import { checksum, fields, id, integer, obj, order } from "../rights/check.js";
import { reconcile } from "../exchange/handover.js";
import { readPolicy } from "../rights/catalogue.js";
import { replay } from "../rights/register.js";
import { allocate, type Decision } from "../screening/allocate.js";
import { deskSummary } from "../screening/summary.js";
import { readProgramme } from "../screening/requests.js";

export interface DeskInputs {
  policy: string;
  programme: string;
  manifest: string;
  width: number;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function canonical(value: unknown): string {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    throw new Error("unsupported value in report");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(item => canonical(item)).join(",") + "]";
  const fields = Object.entries(value).sort(([a], [b]) => order(a, b));
  return "{" + fields.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

export function fingerprint(value: unknown) {
  return digest(canonical(value));
}

function sourcesByName(sources: Source[]) {
  return sources.map(({ label, length, sha }) => ({ label, length, sha }))
    .sort((a, b) => order(a.label, b.label));
}

export async function compute(input: DeskInputs, cutoff: number) {
  const [policyInput, programmeInput, files] = await Promise.all([
    readJSON(input.policy),
    readJSON(input.programme),
    loadExchange(input.manifest, input.width),
  ]);
  const policy = readPolicy(policyInput);
  const programme = readProgramme(programmeInput, policy);
  const registry = replay(policy, files.sources, cutoff);
  const screening = allocate(policy, programme, registry, cutoff);
  return {
    schema: "screening-desk/1" as const,
    festival: policy.festival,
    cutoff,
    inputs: {
      policy: fingerprint(policy),
      programme: fingerprint({
        bookings: programme.bookings,
        requests: programme.requests.slice().sort((a, b) => order(a.id, b.id)),
      }),
      files: sourcesByName(files.sources),
      handovers: fingerprint([...files.handovers].sort(([a], [b]) => order(a, b))),
    },
    deliveries: registry.sources,
    importFaults: registry.loose,
    disputes: registry.disputes,
    rulings: registry.rulings,
    handovers: files.sources.slice().sort((a, b) => order(a.label, b.label))
      .map(source => reconcile(source, files.handovers.get(source.label), cutoff)),
    filings: registry.decisions,
    screenings: screening.decisions,
    usage: screening.usage,
    summary: deskSummary(screening.decisions),
  };
}

export type Report = Awaited<ReturnType<typeof compute>>;

export interface Sealed {
  checksum: string;
  report: Report;
}

export function seal(report: Report): Sealed {
  return { checksum: fingerprint(report), report };
}

export async function issue(inputs: DeskInputs, cutoff: number, path: string) {
  const envelope = seal(await compute(inputs, cutoff));
  await publish(path, envelope);
  return envelope;
}

function holdReport(value: unknown): Report {
  const report = obj(value, "sealed report");
  fields(report, ["schema", "festival", "cutoff", "inputs", "deliveries", "importFaults",
    "disputes", "rulings", "filings", "screenings", "usage", "handovers", "summary"], "sealed report");
  if (report.schema !== "screening-desk/1") throw new Error("unsupported report schema");
  id(report.festival, "report festival");
  integer(report.cutoff, "report cutoff", 0, 1_000_000);
  const inputs = obj(report.inputs, "report inputs");
  fields(inputs, ["policy", "programme", "files", "handovers"], "report inputs");
  checksum(inputs.policy, "policy digest");
  checksum(inputs.programme, "programme digest");
  checksum(inputs.handovers, "handover inventory digest");
  if (!Array.isArray(inputs.files) || !inputs.files.length) throw new Error("missing source inventory");
  for (const field of ["deliveries", "importFaults", "disputes", "rulings",
    "filings", "screenings", "usage", "handovers"] as const) {
    if (!Array.isArray(report[field])) throw new Error("invalid report collection " + field);
  }
  obj(report.summary, "desk summary");
  const key = (item: unknown) => id(obj(item, "report screening").id, "report request id");
  const ids = report.screenings as unknown[];
  if (new Set(ids.map(key)).size !== ids.length) throw new Error("duplicate report request");
  return report as unknown as Report;
}

export async function readSeal(path: string): Promise<Sealed> {
  const input = obj(await readJSON(path, 64 * 1024 * 1024), "report envelope");
  fields(input, ["checksum", "report"], "report envelope");
  const declared = checksum(input.checksum, "report digest");
  if (declared !== fingerprint(input.report)) throw new Error("report checksum disagrees");
  return { report: holdReport(input.report), checksum: declared };
}

export async function verify(path: string, inputs: DeskInputs) {
  const expected = await readSeal(path);
  const report = await compute(inputs, expected.report.cutoff);
  if (report.inputs.policy !== expected.report.inputs.policy) throw new Error("policy differs from issued inputs");
  if (report.inputs.programme !== expected.report.inputs.programme) throw new Error("programme differs from issued inputs");
  if (report.inputs.handovers !== expected.report.inputs.handovers) throw new Error("handovers differ from issued inputs");
  if (fingerprint(report.inputs.files) !== fingerprint(expected.report.inputs.files)) {
    throw new Error("delivery files differ from issued inputs");
  }
  if (fingerprint(report) !== expected.checksum) throw new Error("recomputed decisions differ from issued report");
  return { verified: true, checksum: expected.checksum, cutoff: report.cutoff, requests: report.screenings.length };
}

export async function getDecision(path: string, request: string): Promise<{ sealed: Sealed; decision: Decision }> {
  const sealed = await readSeal(path);
  const decision = sealed.report.screenings.find(row => row.id === request);
  if (!decision) throw new Error("request absent from report");
  return { sealed, decision };
}
