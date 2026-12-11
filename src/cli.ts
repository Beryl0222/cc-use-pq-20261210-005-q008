import { parseArgs } from "node:util";
import { id, integer } from "./rights/check.js";
import { compute, issue, verify, type DeskInputs } from "./reports/archive.js";
import { compare } from "./reports/changes.js";
import { inspectIntake } from "./reports/intake.js";
import { evidence } from "./reports/evidence.js";

const usage = [
  "desk preview --policy FILE --programme FILE --manifest FILE --cutoff MINUTE [--width BYTES]",
  "desk issue --policy FILE --programme FILE --manifest FILE --cutoff MINUTE --output FILE [--width BYTES]",
  "desk verify --policy FILE --programme FILE --manifest FILE --report FILE [--width BYTES]",
  "desk evidence --report FILE --manifest FILE --request ID [--partner ID --delivery ID]",
  "desk intake --report FILE --partner ID --delivery ID",
  "desk compare --before FILE --after FILE",
].join("\n");

const inputs = ["policy", "programme", "manifest", "width"];
const commands: Record<string, readonly string[]> = {
  preview: [...inputs, "cutoff"],
  issue: [...inputs, "cutoff", "output"],
  verify: [...inputs, "report"],
  evidence: ["report", "manifest", "request", "partner", "delivery"],
  compare: ["before", "after"],
  intake: ["report", "partner", "delivery"],
};

function options(command: string, args: string[]) {
  const names = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!names) throw new Error("unknown command");
  const definitions = Object.fromEntries(names.map(name => [name, { type: "string" as const }]));
  const parsed = parseArgs({ args, options: definitions, strict: true, allowPositionals: false, tokens: true });
  const found = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (found.has(token.name)) throw new Error("repeated option --" + token.name);
    found.add(token.name);
  }
  return parsed.values;
}

function requireValue(values: Record<string, string | undefined>, key: string) {
  const value = values[key];
  if (!value) throw new Error("missing --" + key);
  return value;
}

function deskInput(values: Record<string, string | undefined>): DeskInputs {
  return {
    policy: requireValue(values, "policy"),
    programme: requireValue(values, "programme"),
    manifest: requireValue(values, "manifest"),
    width: integer(values.width ?? 16384, "read width", 1, 1024 * 1024),
  };
}

async function main(args: string[]): Promise<unknown> {
  if (args.length === 1 && args[0] === "--help") return usage;
  const [command, ...rest] = args;
  const values = options(command, rest);
  if (command === "compare") return compare(requireValue(values, "before"), requireValue(values, "after"));
  if (command === "intake") {
    return inspectIntake(requireValue(values, "report"), id(values.partner, "partner"), id(values.delivery, "delivery"));
  }
  if (command === "evidence") {
    const partner = values.partner === undefined ? null : id(values.partner, "partner");
    const delivery = values.delivery === undefined ? null : id(values.delivery, "delivery");
    if ((partner === null) !== (delivery === null)) throw new Error("--partner and --delivery belong together");
    return evidence(requireValue(values, "report"), requireValue(values, "manifest"),
      id(values.request, "request id"), partner && delivery ? { partner, delivery } : undefined);
  }
  const input = deskInput(values);
  if (command === "verify") return verify(requireValue(values, "report"), input);
  const cutoff = integer(values.cutoff, "cutoff", 0, 1_000_000);
  if (command === "preview") return compute(input, cutoff);
  const saved = await issue(input, cutoff, requireValue(values, "output"));
  return { checksum: saved.checksum, cutoff, requests: saved.report.screenings.length };
}

main(process.argv.slice(2)).then(result => {
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
