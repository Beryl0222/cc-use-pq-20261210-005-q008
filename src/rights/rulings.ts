/**
 * Ruling domain entry point.
 *
 * The dispute registry and the adjudication-notice parser live in
 * `./disputes.js`; this module re-exports that surface under the ruling
 * vocabulary used by the desk and by integrations.
 */
export {
  CONFIRM_TAGS,
  REVOKE_TARGETS,
  isRulingControlRow,
  rulingOrder,
  bodyDigestOf,
  extractRulings,
  foldRulingMaterials,
  resolveDisputes,
  disputeFor,
} from "./disputes.js";
export type {
  RulingKind,
  RulingStatus,
  RulingTarget,
  RulingRecord,
  DisputeCopy,
  DisputeSideView,
  DisputeState,
  DisputeView,
  DisputeResolution,
} from "./disputes.js";

import { resolveDisputes } from "./disputes.js";
import type { Policy } from "./catalogue.js";
import type { Source } from "../exchange/delivery.js";

/** Alias of {@link resolveDisputes}: adjudicate every dispute at a cutoff. */
export function adjudicate(policy: Policy, files: readonly Source[], cutoff: number) {
  return resolveDisputes(policy, files, cutoff);
}

/** Alias used by reports that only need the resolved dispute views. */
export function resolveRulings(policy: Policy, files: readonly Source[], cutoff: number) {
  return resolveDisputes(policy, files, cutoff);
}
