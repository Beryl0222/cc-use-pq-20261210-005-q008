import { readSeal } from "./archive.js";

/** List every content dispute and every ruling record sealed in a report. */
export async function inspectDisputes(path: string) {
  const { checksum, report } = await readSeal(path);
  return {
    checksum,
    cutoff: report.cutoff,
    festival: report.festival,
    disputes: report.disputes,
    rulings: report.rulings,
    summary: {
      disputes: report.disputes.length,
      open: report.disputes.filter(row => row.state === "open").length,
      resolved: report.disputes.filter(row => row.state === "resolved").length,
      contradictory: report.disputes.filter(row => row.state === "contradictory").length,
      rulings: report.rulings.length,
    },
  };
}
