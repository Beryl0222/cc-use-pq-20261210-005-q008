import { checksum, distinct, fields, id, integer, list, obj, order } from "../rights/check.js";
import type { Source } from "./delivery.js";

interface Declared {
  partner: string;
  delivery: string;
  received: number;
  digest: string;
  records: number;
}

export interface Handover {
  file: string;
  deliveryCount: number;
  issuedAt: number;
  receipts: Declared[];
}

export interface Reconciliation {
  file: string;
  declaredCount: number;
  observedCount: number;
  attached: boolean;
  findings: {
    partner: string | null;
    delivery: string | null;
    received: number | null;
    start?: number;
    end?: number;
    state: "consistent" | "unlisted" | "missing" | "changed" | "incomplete" | "anonymous" | "duplicate" | "disputed";
  }[];
}

function receiptKey(receipt: Pick<Declared, "partner" | "delivery">) {
  return receipt.partner + "/" + receipt.delivery;
}

function declaration(value: unknown, issuedAt: number): Declared {
  const row = obj(value, "expected receipt");
  fields(row, ["partner", "delivery", "received", "digest", "records"], "expected receipt");
  return {
    partner: id(row.partner, "expected partner"),
    delivery: id(row.delivery, "expected delivery"),
    received: integer(row.received, "expected receipt time", 0, issuedAt),
    digest: checksum(row.digest, "expected delivery digest"),
    records: integer(row.records, "expected records", 0, 12000),
  };
}

export function readHandover(value: unknown, label: string): Handover {
  const row = obj(value, "handover");
  fields(row, ["schema", "file", "deliveryCount", "issuedAt", "receipts"], "handover");
  if (row.schema !== "screening-handover/1") throw new Error("unsupported handover version");
  if (id(row.file, "handover label") !== label) throw new Error("handover label differs from manifest");
  const issuedAt = integer(row.issuedAt, "handover issue minute");
  const declared = integer(row.deliveryCount, "declared deliveries", 0, 2048);
  const receipts = list(row.receipts, "expected receipts", declared, declared, value => declaration(value, issuedAt));
  distinct(receipts.map(receiptKey), "handover receipts");
  return {
    file: label,
    deliveryCount: declared,
    issuedAt,
    receipts: receipts.sort((a, b) => order(receiptKey(a), receiptKey(b))),
  };
}

export function reconcile(source: Source, handover: Handover | undefined, cutoff: number): Reconciliation {
  const observed = source.deliveries.filter(row => !row.header || row.header.received <= cutoff);
  const attached = !!handover && handover.issuedAt <= cutoff;
  const declarations = new Map(attached ? handover.receipts.map(row => [receiptKey(row), row]) : []);
  const observedKeys = new Map<string, number>();
  const observedShas = new Map<string, Set<string>>();
  for (const delivery of observed) {
    if (!delivery.header) continue;
    const key = receiptKey({ partner: delivery.header.partner, delivery: delivery.header.id });
    observedKeys.set(key, (observedKeys.get(key) ?? 0) + 1);
    const shas = observedShas.get(key) ?? new Set<string>();
    shas.add(delivery.sha);
    observedShas.set(key, shas);
  }
  const findings: Reconciliation["findings"] = [];
  for (const delivery of observed) {
    const head = delivery.header;
    const key = head ? receiptKey({ partner: head.partner, delivery: head.id }) : "";
    const prior = declarations.get(key);
    const location = { partner: head?.partner ?? null, delivery: head?.id ?? null,
      received: head?.received ?? null, start: delivery.start, end: delivery.end };
    let state: Reconciliation["findings"][number]["state"];
    if (!head) state = "anonymous";
    else if (!delivery.valid) state = "incomplete";
    else if ((observedShas.get(key)?.size ?? 0) > 1) state = "disputed";
    else if ((observedKeys.get(key) ?? 0) > 1) state = "duplicate";
    else if (!prior) state = "unlisted";
    else if (head.received !== prior.received || delivery.sha !== prior.digest ||
      delivery.entries.length !== prior.records) state = "changed";
    else state = "consistent";
    findings.push({ ...location, state });
  }
  for (const [key, declared] of declarations) {
    if (!observedKeys.has(key)) {
      findings.push({ partner: declared.partner, delivery: declared.delivery,
        received: declared.received, state: "missing" });
    }
  }
  return { file: source.label, declaredCount: declarations.size, observedCount: observed.length, attached, findings };
}

export function handoverFor(source: Source, issuedAt: number): Handover {
  const receipts = source.deliveries.map(row => {
    if (!row.valid || !row.header) throw new Error("cannot describe an incomplete delivery");
    if (row.header.received > issuedAt) throw new Error("cannot describe a future delivery");
    return { partner: row.header.partner, delivery: row.header.id, received: row.header.received,
      digest: row.sha, records: row.entries.length };
  });
  distinct(receipts.map(receiptKey), "handover receipts");
  return { file: source.label, deliveryCount: receipts.length, issuedAt, receipts };
}
