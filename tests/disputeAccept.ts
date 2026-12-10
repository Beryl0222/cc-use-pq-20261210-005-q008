import assert from "node:assert/strict";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { compare } from "../src/reports/changes.js";
import { inspectIntake } from "../src/reports/intake.js";
import { inspectDisputes } from "../src/reports/disputes.js";
import {
  HANDOVER, ISSUER, MAIN_MARKER, RULING_MARKER, VENUE_MARKER, makeWorld,
} from "./dispute-kit.js";

/**
 * Acceptance for pq-20261210-005-008: two independent period archives.
 * Period one is prepared byte-for-byte as the dispute-day input; both periods
 * are recomputed with different read widths.  The site traces the result with
 * the two disputed originals and the ruling notice.
 */
const day = await makeWorld("day", 1);
const ruled = await makeWorld("ruled-main", 7);
try {
  const dayReport = `${day.directory}/day.json`;
  const ruledReport = `${ruled.directory}/ruled.json`;
  const dayIssued = await issue(day.inputs, 100, dayReport);
  const ruledIssued = await issue(ruled.inputs, 120, ruledReport);

  const dayDecision = dayIssued.report.screenings.find(row => row.id === "DisputeShow")!;
  const ruledDecision = ruledIssued.report.screenings.find(row => row.id === "DisputeShow")!;
  assert.equal(dayDecision.outcome, "refused");
  assert.equal(dayIssued.report.disputes[0].state, "open");
  assert.equal(ruledDecision.outcome, "allocated");
  assert.equal(ruledDecision.selected, "Morning");
  assert.equal(ruledIssued.report.disputes[0].state, "resolved");
  assert.equal(ruledIssued.report.disputes[0].winnerSha, ruled.shas.main);

  // Recompute both periods with different read sizes and bind the seals.
  assert.equal((await verify(dayReport, { ...day.inputs, width: 8192 })).verified, true);
  assert.equal((await verify(ruledReport, { ...ruled.inputs, width: 1 })).verified, true);

  // Each station's independent handover sheet reconciles its own bytes even
  // though two stations share the disputed identity.
  for (const report of [dayIssued.report, ruledIssued.report]) {
    for (const handover of report.handovers) {
      assert.equal(handover.attached, true, handover.file + " handover attached");
      assert.ok(handover.findings.every(finding => finding.state === "consistent"),
        handover.file + " reconciles: " + JSON.stringify(handover.findings));
    }
  }

  // Evidence回查: both disputed originals plus the ruling notice.
  const citation = await evidence(ruledReport, ruled.inputs.manifest, "DisputeShow");
  const texts = citation.records.map(row => row.text);
  assert.ok(texts.some(text => text.includes(MAIN_MARKER)), "main original bytes cited");
  assert.ok(texts.some(text => text.includes(VENUE_MARKER)), "venue original bytes cited");
  assert.ok(texts.some(text => text.includes(RULING_MARKER)), "ruling notice bytes cited");
  const files = [...new Set(citation.records.map(row => row.file))].sort();
  assert.deepEqual(files, ["CityDesk", "MainStation", "Rulings", "SubVenue"].sort());

  // Intake from the disputed identity and from the ruling body's own notice.
  const disputeIntake = await inspectIntake(ruledReport, ISSUER, HANDOVER);
  assert.equal(disputeIntake.dispute?.state, "resolved");
  assert.equal(disputeIntake.dispute?.winnerSha, ruled.shas.main);
  assert.equal(disputeIntake.screenings[0].outcome, "allocated");
  const rulingIntake = await inspectIntake(ruledReport, "Arbiter", "RuleNoticeMain");
  assert.equal(rulingIntake.rulings[0].status, "active");
  const board = await inspectDisputes(ruledReport);
  assert.equal(board.summary.resolved, 1);

  // Period comparison keeps the day archive as the refused issue and shows the
  // later ruling changing the application outcome.
  const changes = await compare(dayReport, ruledReport);
  const shown = changes.screenings.find(row => row.id === "DisputeShow")!;
  assert.equal(shown.change, "outcome");
  assert.equal(shown.before?.outcome, "refused");
  assert.equal(shown.after?.outcome, "allocated");

  // Edge guarantees on fresh worlds.
  const contradiction = await makeWorld("contradiction", 1);
  const revoked = await makeWorld("revoked", 1);
  const broken = await makeWorld("broken", 1);
  try {
    const c = await issue(contradiction.inputs, 130, `${contradiction.directory}/c.json`);
    assert.equal(c.report.disputes[0].state, "contradictory");
    assert.equal(c.report.screenings[0].outcome, "refused");
    const r = await issue(revoked.inputs, 150, `${revoked.directory}/r.json`);
    assert.equal(r.report.disputes[0].state, "open");
    assert.equal(r.report.screenings[0].outcome, "refused");
    const b = await issue(broken.inputs, 120, `${broken.directory}/b.json`);
    assert.equal(b.report.disputes[0].state, "open");
    assert.equal(b.report.rulings.length, 0);
  } finally {
    await contradiction.close();
    await revoked.close();
    await broken.close();
  }

  console.log(JSON.stringify({
    scenario: "pq-20261210-005-008",
    day: { cutoff: 100, outcome: dayDecision.outcome, dispute: dayIssued.report.disputes[0].state, checksum: dayIssued.checksum },
    ruled: {
      cutoff: 120, outcome: ruledDecision.outcome, selected: ruledDecision.selected,
      dispute: ruledIssued.report.disputes[0].state, winner: "MainStation/" + ruled.shas.main.slice(0, 12),
      citations: citation.records.length, files, checksum: ruledIssued.checksum,
    },
    compare: shown.change,
    edgeCases: { contradictory: "preserved", revoked: "reopened", unclosed: "ignored" },
    verified: true,
  }, null, 2));
} finally {
  await day.close();
  await ruled.close();
}
