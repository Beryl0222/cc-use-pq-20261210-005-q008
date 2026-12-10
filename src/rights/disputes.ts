import { createHash } from "node:crypto";
import type { Delivery, Origin, Source } from "../exchange/delivery.js";
import { checksum, id, integer, order, words } from "./check.js";
import { filing, type Filing } from "./filings.js";
import type { Policy } from "./catalogue.js";

/**
 * Content disputes and adjudication notices.
 *
 * A dispute is the existing receipt identity `partner/delivery` carried by two
 * (or more) complete, sealed volumes whose whole-volume fingerprints differ.
 * Byte-identical copies are repeats and never form a dispute.
 *
 * A ruling is itself a sealed delivery (`OPEN ... CLOSE`) whose body uses the
 * `RULING` row type (or the accepted `VERDICT` alias).  It names the exact
 * original it confirms through the issuer, the handover number and the
 * original fingerprint (the whole-volume seal digest, or equivalently the
 * declared body summary).  A ruling material can be revoked with a
 * `CANCEL,<ruling id>,<revision>,ruling,<reason>` row.  A notice whose seal is
 * not closed or whose digest/count fails never contributes rows, so it cannot
 * lift a dispute.
 */

export const CONFIRM_TAGS = ["RULING", "VERDICT", "AWARD", "DECISION", "CONFIRM"] as const;
export const REVOKE_TARGETS = new Set(["ruling", "verdict", "award", "decision", "confirm"]);
const VERDICT_WORDS = new Set(["confirm", "confirmed", "uphold", "upheld", "valid", "award"]);
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGER = /^\d+$/;

export type RulingKind = "confirm" | "revoke" | "malformed";
export type RulingStatus =
  | "recorded"
  | "active"
  | "superseded"
  | "revoked"
  | "revocation"
  | "ineffective"
  | "malformed";

export interface RulingTarget {
  partner: string;
  delivery: string;
  sha: string;
}

export interface RulingRecord {
  kind: RulingKind;
  tag: string;
  /** The OPEN-header partner of the adjudication notice (the ruling body). */
  authority: string;
  key?: string;
  version?: number;
  /** Receipt minute of the ruling envelope. */
  received: number;
  reason: string;
  origin: Origin;
  target?: RulingTarget;
  status: RulingStatus;
  detail?: string;
}

export interface DisputeCopy {
  file: string;
  start: number;
  end: number;
  sha: string;
  received: number;
}

export interface DisputeSideView {
  partner: string;
  delivery: string;
  received: number;
  /** Whole-volume fingerprint of this specific original. */
  sha: string;
  /** Body summary declared by the CLOSE row (SHA-256 over body row digests). */
  bodyDigest: string;
  file: string;
  start: number;
  end: number;
  copies: DisputeCopy[];
  /** Parsed authorization/hold/cancel rows carried by this original. */
  rows: Filing[];
  rowErrors: { origin: Origin; detail: string }[];
}

export type DisputeState = "open" | "resolved" | "contradictory";

export interface DisputeView {
  key: string;
  partner: string;
  delivery: string;
  state: DisputeState;
  winnerSha: string | null;
  sameTimeConflict: boolean;
  reason?: string;
  sides: DisputeSideView[];
  /** Every ruling record that targets this identity, including revocations. */
  rulings: RulingRecord[];
}

interface ReceiptRef {
  file: string;
  delivery: Delivery;
}

interface DisputeGroup {
  partner: string;
  delivery: string;
  receipts: ReceiptRef[];
}

export interface DisputeResolution {
  views: DisputeView[];
  rulings: RulingRecord[];
  /** Dispute key -> the exact delivery a valid ruling selected. */
  winners: Map<string, Delivery>;
}

export function isRulingControlRow(cells: readonly string[]): boolean {
  const tag = cells[0];
  if ((CONFIRM_TAGS as readonly string[]).includes(tag)) return true;
  return tag === "CANCEL" && cells.length === 5 && REVOKE_TARGETS.has(cells[3] ?? "");
}

export function rulingOrder(a: RulingRecord, b: RulingRecord): number {
  return a.received - b.received ||
    order(a.authority, b.authority) ||
    order(a.key ?? "", b.key ?? "") ||
    (a.version ?? 0) - (b.version ?? 0) ||
    order(a.origin.file, b.origin.file) ||
    a.origin.start - b.origin.start;
}

/** Recompute the CLOSE-declared body summary from the surviving body rows. */
export function bodyDigestOf(delivery: Delivery): string {
  const hash = createHash("sha256");
  for (const entry of delivery.entries) hash.update(Buffer.from(entry.origin.sha, "hex"));
  return hash.digest("hex");
}

function parseConfirm(cells: string[], authority: string, received: number, origin: Origin): RulingRecord {
  const tag = cells[0];
  if (cells.length < 7) throw new Error("unrecognized ruling shape");
  const key = id(cells[1], "ruling id");
  const version = integer(cells[2], "ruling version", 1, 99999);
  const rest = cells.slice(3);
  const digestAt = rest.findIndex(cell => HEX64.test(cell));
  if (digestAt < 0) throw new Error("ruling is missing the original fingerprint");
  const sha = checksum(rest[digestAt], "ruling target fingerprint");

  const identities: string[] = [];
  for (const token of rest.slice(0, digestAt)) {
    if (VERDICT_WORDS.has(token.toLowerCase()) || INTEGER.test(token)) continue;
    identities.push(id(token, "ruling target identity"));
  }
  if (identities.length !== 2) {
    throw new Error("ruling must name the issuing partner and handover number");
  }
  const [targetPartner, targetDelivery] = identities;

  const after = rest.slice(digestAt + 1);
  const verdictAt = after.findIndex(cell => VERDICT_WORDS.has(cell.toLowerCase()));
  const reasonCells = after.filter((_, index) => index !== verdictAt);
  const reason = words(reasonCells.join("\n"), "ruling reason");
  return {
    kind: "confirm", tag, authority, key, version, received, reason, origin,
    target: { partner: targetPartner, delivery: targetDelivery, sha },
    status: "recorded",
  };
}

function parseRevoke(cells: string[], authority: string, received: number, origin: Origin): RulingRecord {
  const [, keyRaw, versionRaw, targetRaw, reasonRaw] = cells;
  if (!REVOKE_TARGETS.has(targetRaw)) throw new Error("unrecognized cancellation target");
  return {
    kind: "revoke", tag: "CANCEL", authority,
    key: id(keyRaw, "ruling id"),
    version: integer(versionRaw, "ruling version", 1, 99999),
    received, reason: words(reasonRaw, "ruling reason"), origin,
    status: "recorded",
  };
}

/** Extract every well-formed (and report malformed) ruling row visible at cutoff. */
export function extractRulings(files: readonly Source[], cutoff: number): RulingRecord[] {
  const records: RulingRecord[] = [];
  for (const source of files.slice().sort((a, b) => order(a.label, b.label))) {
    for (const delivery of source.deliveries) {
      const head = delivery.header;
      if (!head || head.received > cutoff) continue;
      for (const entry of delivery.entries) {
        const cells = entry.cells;
        if (!isRulingControlRow(cells)) continue;
        try {
          records.push(cells[0] === "CANCEL"
            ? parseRevoke(cells, head.partner, head.received, entry.origin)
            : parseConfirm(cells, head.partner, head.received, entry.origin));
        } catch (error) {
          records.push({
            kind: "malformed", tag: cells[0], authority: head.partner, received: head.received,
            reason: "", origin: entry.origin, status: "malformed",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  return records.sort(rulingOrder);
}

/**
 * Fold revisions of each ruling material.  A later RULING revision supersedes an
 * earlier confirmation of the same `authority/key`; a CANCEL-ruling revokes the
 * current confirmation.  Statuses are assigned in place on the record objects.
 */
export function foldRulingMaterials(records: RulingRecord[]): void {
  const materials = new Map<string, RulingRecord[]>();
  for (const record of records) {
    if (record.kind === "malformed" || !record.key) continue;
    const materialKey = record.authority + "/" + record.key;
    const list = materials.get(materialKey) ?? [];
    list.push(record);
    materials.set(materialKey, list);
  }
  for (const list of materials.values()) {
    list.sort(rulingOrder);
    let active: RulingRecord | null = null;
    for (const record of list) {
      if (record.kind === "revoke") {
        record.status = "revocation";
        if (active) {
          active.status = "revoked";
          active.detail = "confirmation revoked by a later CANCEL ruling";
          active = null;
        }
      } else if (record.kind === "confirm") {
        if (active) active.status = "superseded";
        record.status = "active";
        active = record;
      }
    }
  }
}

function parseSideRows(delivery: Delivery): { rows: Filing[]; rowErrors: DisputeSideView["rowErrors"] } {
  const rows: Filing[] = [];
  const rowErrors: DisputeSideView["rowErrors"] = [];
  const minute = delivery.header!.received;
  for (const entry of delivery.entries) {
    try {
      rows.push(filing(entry, minute));
    } catch (error) {
      rowErrors.push({ origin: entry.origin, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return { rows, rowErrors };
}

function buildSide(group: DisputeGroup, sha: string, copies: ReceiptRef[]): DisputeSideView & { representative: Delivery } {
  const ordered = copies.slice().sort((a, b) =>
    order(a.file, b.file) || a.delivery.start - b.delivery.start);
  const representative = ordered[0].delivery;
  const { rows, rowErrors } = parseSideRows(representative);
  return {
    partner: group.partner,
    delivery: group.delivery,
    received: representative.header!.received,
    sha,
    bodyDigest: bodyDigestOf(representative),
    file: ordered[0].file,
    start: representative.start,
    end: representative.end,
    copies: ordered.map(ref => ({
      file: ref.file, start: ref.delivery.start, end: ref.delivery.end,
      sha: ref.delivery.sha, received: ref.delivery.header!.received,
    })),
    rows,
    rowErrors,
    representative,
  };
}

function latestOf(records: RulingRecord[]): RulingRecord {
  return records.slice().sort(rulingOrder).at(-1)!;
}

function openReason(keyRecords: RulingRecord[]): string {
  if (!keyRecords.length) return "no ruling notice received for this handover by the cutoff";
  const active = keyRecords.filter(r => r.status === "active");
  if (!active.length) {
    if (keyRecords.some(r => r.status === "revoked")) return "the confirming ruling was revoked";
    if (keyRecords.some(r => r.status === "ineffective")) return "the ruling does not identify a received original";
    return "no active confirmation for this handover";
  }
  return "the dispute remains unresolved";
}

/** Resolve every content dispute visible at `cutoff` using visible rulings. */
export function resolveDisputes(policy: Policy, files: readonly Source[], cutoff: number): DisputeResolution {
  const knownPartners = new Set(policy.partners);
  const records = extractRulings(files, cutoff);
  foldRulingMaterials(records);

  const groups = new Map<string, DisputeGroup>();
  for (const source of files.slice().sort((a, b) => order(a.label, b.label))) {
    for (const delivery of source.deliveries) {
      const head = delivery.header;
      if (!head || !delivery.valid || head.received > cutoff) continue;
      if (!knownPartners.has(head.partner)) continue;
      const key = head.partner + "/" + head.id;
      const group = groups.get(key) ?? { partner: head.partner, delivery: head.id, receipts: [] };
      group.receipts.push({ file: source.label, delivery });
      groups.set(key, group);
    }
  }

  const views: DisputeView[] = [];
  const winners = new Map<string, Delivery>();
  const sortedGroups = [...groups.values()].sort((a, b) =>
    order(a.partner + "/" + a.delivery, b.partner + "/" + b.delivery));

  for (const group of sortedGroups) {
    const key = group.partner + "/" + group.delivery;
    const byFingerprint = new Map<string, ReceiptRef[]>();
    for (const ref of group.receipts) {
      const list = byFingerprint.get(ref.delivery.sha) ?? [];
      list.push(ref);
      byFingerprint.set(ref.delivery.sha, list);
    }
    // Byte-identical copies share a fingerprint and are normal repeats.
    if (byFingerprint.size < 2) continue;

    const sides = [...byFingerprint.entries()]
      .sort(([a], [b]) => order(a, b))
      .map(([sha, copies]) => buildSide(group, sha, copies));
    const sideViews: DisputeSideView[] = sides.map(({ representative: _representative, ...view }) => view);
    const sealShas = new Set(sides.map(side => side.sha));
    // A body summary is only a unique alias for a seal when exactly one side
    // carries that body; otherwise it cannot identify a specific original.
    const bodyToSeals = new Map<string, Set<string>>();
    for (const side of sides) {
      const set = bodyToSeals.get(side.bodyDigest) ?? new Set<string>();
      set.add(side.sha);
      bodyToSeals.set(side.bodyDigest, set);
    }

    const keyConfirmations = records.filter(record =>
      record.kind === "confirm" && record.target &&
      record.target.partner === group.partner && record.target.delivery === group.delivery);
    const materialKeys = new Set(keyConfirmations.map(record => record.authority + "/" + record.key));
    const relatedRevocations = records.filter(record =>
      record.kind === "revoke" && record.key && materialKeys.has(record.authority + "/" + record.key));
    const disputeRulings = [...keyConfirmations, ...relatedRevocations].sort(rulingOrder);

    const matched: RulingRecord[] = [];
    for (const record of keyConfirmations) {
      if (record.status !== "active" || !record.target) continue;
      const declared = record.target.sha;
      if (sealShas.has(declared)) {
        matched.push(record);
      } else {
        const seals = bodyToSeals.get(declared);
        const alias = seals && seals.size === 1 ? [...seals][0] : null;
        if (alias) {
          // The ruling cited the CLOSE body summary; bind it to the exact seal.
          record.target = { ...record.target, sha: alias };
          matched.push(record);
        } else {
          record.status = "ineffective";
          record.detail = seals ? "ruling body summary is shared by multiple originals"
            : "ruling fingerprint matches neither sealed original";
        }
      }
    }

    const byTarget = new Map<string, RulingRecord[]>();
    for (const record of matched) {
      const targetSha = record.target!.sha;
      const list = byTarget.get(targetSha) ?? [];
      list.push(record);
      byTarget.set(targetSha, list);
    }

    let state: DisputeState = "open";
    let winnerSha: string | null = null;
    let reason: string | undefined = openReason(keyConfirmations);

    if (byTarget.size === 1) {
      state = "resolved";
      winnerSha = [...byTarget.keys()][0];
      reason = undefined;
    } else if (byTarget.size > 1) {
      const minutes = new Set(matched.map(record => record.received));
      if (minutes.size === 1) {
        state = "contradictory";
        winnerSha = null;
        reason = `contradictory confirmations received at minute ${[...minutes][0]}; dispute preserved`;
      } else {
        // Ordered receipts: the latest visible confirmation decides the period.
        const winner = latestOf(matched);
        state = "resolved";
        winnerSha = winner.target!.sha;
        reason = "later confirmation resolves the earlier conflicting confirmation";
      }
    }

    if (winnerSha) {
      const side = sides.find(candidate => candidate.sha === winnerSha);
      if (side) winners.set(key, side.representative);
    }

    views.push({
      key,
      partner: group.partner,
      delivery: group.delivery,
      state,
      winnerSha,
      sameTimeConflict: state === "contradictory",
      ...(reason ? { reason } : {}),
      sides: sideViews,
      rulings: disputeRulings,
    });
  }

  return { views, rulings: records, winners };
}

/** Convenience lookup used by reports and the intake command. */
export function disputeFor(views: readonly DisputeView[], partner: string, delivery: string) {
  return views.find(view => view.key === partner + "/" + delivery) ?? null;
}
