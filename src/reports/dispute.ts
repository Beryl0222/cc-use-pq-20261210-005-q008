import { inspectDisputes } from "./disputes.js";
import { readSeal } from "./archive.js";

export { inspectDisputes };

/** Singular alias: inspect the disputes and rulings sealed in a report. */
export async function inspectDispute(path: string) {
  return inspectDisputes(path);
}

export async function inspectRulings(path: string) {
  const { checksum, report } = await readSeal(path);
  return { checksum, cutoff: report.cutoff, rulings: report.rulings };
}
