import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { compute, issue, verify, type Report } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { inspectDisputes } from "../src/reports/disputes.js";
import { compare } from "../src/reports/changes.js";
import { resolveDisputes } from "../src/rights/disputes.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { policy } from "./fixtures.js";
import {
  AUTHORITY, HANDOVER, ISSUER, MAIN_MARKER, RULING_MARKER, VENUE_MARKER,
  makeWorld, makeDayWorld, type World,
} from "./dispute-kit.js";

const run = promisify(execFile);
const cli = (args: string[]) => run(process.execPath, ["dist/src/cli.js", ...args]);
const catalogue = readPolicy(policy);

async function issueAt(world: World, cutoff: number, name = `at-${cutoff}.json`, width?: number) {
  const target = join(world.directory, name);
  const inputs = width === undefined ? world.inputs : { ...world.inputs, width };
  const issued = await issue(inputs, cutoff, target);
  return { target, issued, report: issued.report };
}

function screening(report: Report, id: string) {
  const found = report.screenings.find(row => row.id === id);
  if (!found) throw new Error("screening absent: " + id);
  return found;
}

function northHolder(attempt: { holders?: { holder: string; reason: string; selected?: { reference: string; origin: { sha: string; file: string } } }[] }) {
  const holder = attempt.holders?.find(row => row.holder === ISSUER);
  if (!holder) throw new Error("NorthStudio holder result absent");
  return holder;
}

test("dispute day archive stays open and explains why DisputeShow cannot be scheduled", async t => {
  const world = await makeWorld("day", 1);
  t.after(world.close);
  const { target, issued, report } = await issueAt(world, 100, "day-100.json", 1);

  assert.equal(report.disputes.length, 1);
  const dispute = report.disputes[0];
  assert.equal(dispute.key, `${ISSUER}/${HANDOVER}`);
  assert.equal(dispute.state, "open");
  assert.equal(dispute.winnerSha, null);
  assert.equal(dispute.sides.length, 2);
  assert.deepEqual(dispute.sides.map(side => side.sha).sort(), [world.shas.main, world.shas.venue].sort());
  assert.ok(dispute.sides.every(side => side.bodyDigest && side.bodyDigest.length === 64));

  // Both sealed originals remain registered as competing receipts; the
  // same-number CityUnit receipt is an independent, normally received one.
  const identityNotes = report.deliveries.filter(row => row.delivery === HANDOVER);
  const northNotes = identityNotes.filter(row => row.partner === ISSUER);
  assert.equal(northNotes.length, 2);
  assert.deepEqual(northNotes.map(row => row.status).sort(), ["competing", "competing"]);
  const cityDecoy = report.deliveries.find(row => row.partner === "CityUnit" && row.delivery === HANDOVER);
  assert.equal(cityDecoy?.status, "received");

  const decision = screening(report, "DisputeShow");
  assert.equal(decision.outcome, "refused");
  assert.deepEqual(decision.attempts.map(attempt => attempt.code), ["rights_missing", "rights_missing"]);
  const morning = decision.attempts[0];
  const afternoon = decision.attempts[1];
  assert.equal(morning.disputes?.[0].state, "open");
  assert.equal(morning.disputes?.[0].originals[0].begin, 100);
  assert.equal(morning.disputes?.[0].originals[0].end, 145);
  assert.equal(afternoon.disputes?.[0].originals[0].begin, 145);
  assert.equal(afternoon.disputes?.[0].originals[0].end, 205);
  assert.equal(morning.disputes?.[0].rulings.length, 0);

  // Evidence traces both disputed originals for the current-day result.
  const receipt = await evidence(target, world.inputs.manifest, "DisputeShow");
  const texts = receipt.records.map(row => row.text);
  assert.ok(texts.some(text => text.includes(MAIN_MARKER)));
  assert.ok(texts.some(text => text.includes(VENUE_MARKER)));
  assert.ok(receipt.records.some(row => row.file === "MainStation" && row.text.startsWith("GRANT,")));
  assert.ok(receipt.records.some(row => row.file === "SubVenue" && row.text.startsWith("GRANT,")));

  // The frozen day-one inputs recompute identically at a different read width.
  const checked = await verify(target, { ...world.inputs, width: 8192 });
  assert.equal(checked.verified, true);
  assert.equal(checked.checksum, issued.checksum);

  const intake = await inspectIntake(target, ISSUER, HANDOVER);
  assert.equal(intake.dispute?.state, "open");
  assert.equal(intake.receipts.length, 2);
  assert.equal(intake.screenings[0].request, "DisputeShow");
  assert.ok(intake.screenings[0].usages.some(usage =>
    usage.disputed?.some(hit => hit.reference === "NorthStudio/grant/Shared")));

  const listed = await inspectDisputes(target);
  assert.deepEqual(listed.summary, { disputes: 1, open: 1, resolved: 0, contradictory: 0, rulings: 0 });

  const cliOut = JSON.parse((await cli([
    "intake", "--report", target, "--partner", ISSUER, "--delivery", HANDOVER,
  ])).stdout);
  assert.equal(cliOut.dispute.state, "open");
  const cliDisputes = JSON.parse((await cli(["disputes", "--report", target])).stdout);
  assert.equal(cliDisputes.disputes[0].sides.length, 2);
});

test("a ruling bound to the exact main fingerprint resolves the dispute and selects Morning", async t => {
  const world = await makeWorld("ruled-main", 7);
  t.after(world.close);
  const { target, issued, report } = await issueAt(world, 120, "ruled-main-120.json", 7);

  assert.equal(report.disputes.length, 1);
  const dispute = report.disputes[0];
  assert.equal(dispute.state, "resolved");
  assert.equal(dispute.winnerSha, world.shas.main);
  assert.equal(dispute.sameTimeConflict, false);
  assert.equal(dispute.rulings.length, 1);
  const ruling = dispute.rulings[0];
  assert.equal(ruling.kind, "confirm");
  assert.equal(ruling.status, "active");
  assert.equal(ruling.authority, AUTHORITY);
  assert.equal(ruling.key, "RuleShared");
  assert.equal(ruling.target?.partner, ISSUER);
  assert.equal(ruling.target?.delivery, HANDOVER);
  assert.equal(ruling.target?.sha, world.shas.main);
  assert.equal(ruling.origin.delivery, "RuleNoticeMain");
  assert.ok(ruling.reason.includes(RULING_MARKER));
  assert.ok(ruling.reason.includes("跨行列裁定理由"));

  const decision = screening(report, "DisputeShow");
  assert.equal(decision.outcome, "allocated");
  assert.equal(decision.selected, "Morning");
  const morning = decision.attempts[0];
  assert.equal(morning.code, "available");
  assert.equal(morning.disputes?.[0].state, "resolved");
  assert.equal(morning.disputes?.[0].winnerSha, world.shas.main);
  const northMorning = northHolder(morning);
  assert.equal(northMorning.reason, "covered");
  assert.equal(northMorning.selected?.reference, "NorthStudio/grant/Shared");
  const mainGrantRow = readChunks("MainStation", [world.bytes.main]).deliveries[0].entries[0];
  assert.equal(northMorning.selected?.origin.sha, mainGrantRow.origin.sha);
  assert.equal(northMorning.selected?.origin.file, "MainStation");

  // The losing copy is still cited through the dispute block, and the ruling
  // notice bytes are part of the evidence chain.
  const receipt = await evidence(target, world.inputs.manifest, "DisputeShow");
  const byMarker = (marker: string) => receipt.records.find(row => row.text.includes(marker));
  assert.ok(byMarker(MAIN_MARKER), "main original cited");
  assert.ok(byMarker(VENUE_MARKER), "venue original still traceable");
  const rulingRecord = receipt.records.find(row => row.text.includes(RULING_MARKER));
  assert.ok(rulingRecord, "ruling notice cited");
  assert.equal(rulingRecord?.file, "Rulings");
  assert.ok(rulingRecord?.text.startsWith("RULING,"));
  assert.ok(rulingRecord?.text.includes("\r\n"));

  const checked = await verify(target, { ...world.inputs, width: 1 });
  assert.equal(checked.verified, true);
  assert.equal(checked.checksum, issued.checksum);

  const intake = await inspectIntake(target, ISSUER, HANDOVER);
  assert.equal(intake.dispute?.state, "resolved");
  assert.equal(intake.dispute?.winnerSha, world.shas.main);
  const usage = intake.screenings[0].usages.find(item => item.choice === "Morning");
  assert.ok(usage?.selected.includes("NorthStudio/grant/Shared"));
  assert.ok(usage?.disputed?.some(hit => hit.state === "resolved" && hit.winnerSha === world.shas.main));

  const authorityIntake = await inspectIntake(target, AUTHORITY, "RuleNoticeMain");
  assert.equal(authorityIntake.receipts.length, 1);
  assert.equal(authorityIntake.rulings[0].status, "active");
  assert.ok(authorityIntake.screenings.some(item => item.request === "DisputeShow"));

  const cliEvidence = JSON.parse((await cli([
    "evidence", "--report", target, "--manifest", world.inputs.manifest, "--request", "DisputeShow",
  ])).stdout);
  assert.ok(cliEvidence.records.length >= 3);
  assert.ok(cliEvidence.records.some((row: { text: string }) => row.text.includes(RULING_MARKER)));
});

test("a ruling for the venue fingerprint swaps the selected candidate to Afternoon", async t => {
  const world = await makeWorld("ruled-venue");
  t.after(world.close);
  const { target, report } = await issueAt(world, 120, "ruled-venue-120.json");

  assert.equal(report.disputes[0].state, "resolved");
  assert.equal(report.disputes[0].winnerSha, world.shas.venue);
  const decision = screening(report, "DisputeShow");
  assert.equal(decision.outcome, "allocated");
  assert.equal(decision.selected, "Afternoon");
  assert.equal(decision.attempts[0].code, "rights_missing");
  assert.equal(northHolder(decision.attempts[0]).reason, "window");
  assert.equal(decision.attempts[1].code, "available");
  const venueGrantRow = readChunks("SubVenue", [world.bytes.venue]).deliveries[0].entries[0];
  assert.equal(northHolder(decision.attempts[1]).selected?.origin.sha, venueGrantRow.origin.sha);

  const receipt = await evidence(target, world.inputs.manifest, "DisputeShow");
  assert.ok(receipt.records.some(row => row.text.includes(VENUE_MARKER)));
  assert.ok(receipt.records.some(row => row.text.includes(RULING_MARKER)));
});

test("contradictory confirmations at the same minute keep the dispute open", async t => {
  const world = await makeWorld("contradiction");
  t.after(world.close);
  const { target, report } = await issueAt(world, 130, "contradiction-130.json");

  const dispute = report.disputes[0];
  assert.equal(dispute.state, "contradictory");
  assert.equal(dispute.sameTimeConflict, true);
  assert.equal(dispute.winnerSha, null);
  assert.match(dispute.reason ?? "", /contradictory/);
  assert.deepEqual(dispute.rulings.map(r => [r.key, r.status]).sort(), [
    ["RuleA", "active"], ["RuleB", "active"],
  ]);

  const decision = screening(report, "DisputeShow");
  assert.equal(decision.outcome, "refused");
  assert.ok(decision.attempts.every(attempt => attempt.code === "rights_missing"));
  assert.equal(decision.attempts[0].disputes?.[0].state, "contradictory");
  assert.equal(decision.attempts[0].disputes?.[0].rulings.length, 2);

  const receipt = await evidence(target, world.inputs.manifest, "DisputeShow");
  const rulingTexts = receipt.records.filter(row => row.text.startsWith("RULING,"));
  assert.equal(rulingTexts.length, 2);

  // At minute 129 neither same-minute confirmation is visible yet.
  const earlier = await compute({ ...world.inputs, width: 1 }, 129);
  assert.equal(earlier.disputes[0].state, "open");
  assert.equal(earlier.rulings.length, 0);
  assert.equal(screening(earlier, "DisputeShow").outcome, "refused");

  const intake = await inspectIntake(target, ISSUER, HANDOVER);
  assert.equal(intake.dispute?.state, "contradictory");
  assert.equal(intake.screenings[0].outcome, "refused");
});

test("a later revocation reopens the dispute; earlier cutoffs keep the ruling effect", async t => {
  const world = await makeWorld("revoked", 1);
  t.after(world.close);

  const at140 = await compute({ ...world.inputs, width: 1 }, 140);
  assert.equal(at140.disputes[0].state, "resolved");
  assert.equal(at140.disputes[0].winnerSha, world.shas.main);
  assert.equal(screening(at140, "DisputeShow").selected, "Morning");

  const { target, report } = await issueAt(world, 150, "revoked-150.json", 1);
  const dispute = report.disputes[0];
  assert.equal(dispute.state, "open");
  assert.equal(dispute.winnerSha, null);
  const confirm = dispute.rulings.find(r => r.kind === "confirm");
  const cancel = dispute.rulings.find(r => r.kind === "revoke");
  assert.equal(confirm?.status, "revoked");
  assert.equal(cancel?.status, "revocation");
  assert.equal(cancel?.origin.delivery, "RuleCancelMain");
  assert.equal(screening(report, "DisputeShow").outcome, "refused");

  const receipt = await evidence(target, world.inputs.manifest, "DisputeShow");
  assert.ok(receipt.records.some(row => row.text.includes("CANCEL,RuleShared,2,ruling")));

  const intake = await inspectIntake(target, AUTHORITY, "RuleCancelMain");
  assert.equal(intake.rulings[0].kind, "revoke");
  assert.ok(intake.screenings.some(item => item.request === "DisputeShow"));
});

test("an unclosed ruling notice never resolves the dispute", async t => {
  const world = await makeWorld("broken");
  t.after(world.close);
  const { report } = await issueAt(world, 120, "broken-120.json");

  assert.equal(report.disputes[0].state, "open");
  assert.equal(report.rulings.length, 0);
  const brokenNote = report.deliveries.find(row => row.delivery === "RuleNoticeBroken");
  assert.equal(brokenNote?.status, "unclosed");
  assert.ok(brokenNote?.faults.length);
  assert.match(brokenNote.faults[0].reason, /closing absent|digest|count/);
  assert.equal(screening(report, "DisputeShow").outcome, "refused");
});

test("resolution is order-independent and never grabs the same-number other partner", async t => {
  const world = await makeWorld("ruled-main");
  t.after(world.close);
  const mainSource = readChunks("MainStation", [world.bytes.main]);
  const venueSource = readChunks("SubVenue", [world.bytes.venue]);
  const citySource = readChunks("CityDesk", [world.bytes.city]);
  const rulingSource = readChunks("Rulings", [world.bytes.rulings!]);

  const scrambled = [rulingSource, citySource, venueSource, mainSource];
  const resolution = resolveDisputes(catalogue, scrambled, 120);
  assert.equal(resolution.views[0].state, "resolved");
  const winner = resolution.winners.get(`${ISSUER}/${HANDOVER}`)!;
  assert.equal(winner.sha, world.shas.main);
  const winnerOrigin = winner.entries[0].origin;
  assert.equal(winnerOrigin.file, "MainStation");
  assert.equal(winnerOrigin.sha, mainSource.deliveries[0].entries[0].origin.sha);

  // The CityUnit handover with the same number is its own clean receipt.
  const cityGroup = resolution.views.find(view => view.key === `CityUnit/${HANDOVER}`);
  assert.equal(cityGroup, undefined);
  const recomputed = await compute({ ...world.inputs, width: 1 }, 120);
  const cityNote = recomputed.deliveries.find(row => row.partner === "CityUnit" && row.delivery === HANDOVER);
  assert.equal(cityNote?.status, "received");
  assert.ok(recomputed.usage.some(row => row.reference === "CityUnit/grant/CityFull"));
});

test("all volumes interleaved in one CSV stream still resolve to the cited original", async t => {
  const world = await makeWorld("ruled-main");
  t.after(world.close);
  // Everything - both disputed originals, the same-number decoy, unrelated
  // volumes and the sandwiched ruling - lives in one byte stream.
  const stream = Buffer.concat([world.bytes.main, world.bytes.venue, world.bytes.city, world.bytes.rulings!]);
  const source = readChunks("Intake", [stream]);
  // main, venue, city plus chalk-before, the ruling and city-after = 6 volumes.
  assert.equal(source.deliveries.length, 6);
  const programme = readProgramme(JSON.parse(await readFile(world.paths.programme, "utf8")), catalogue);
  const registry = replay(catalogue, [source], 120);
  assert.equal(registry.disputes[0].state, "resolved");
  assert.equal(registry.disputes[0].winnerSha, world.shas.main);
  const answers = allocate(catalogue, programme, registry, 120);
  const shown = answers.decisions.find(row => row.id === "DisputeShow")!;
  assert.equal(shown.outcome, "allocated");
  assert.equal(shown.selected, "Morning");
  assert.equal(shown.disputes?.[0].rulings[0].origin.file, "Intake");
});

test("a ruling fingerprint matching no received original is ineffective", async t => {
  const world = await makeWorld("day");
  t.after(world.close);
  const badRuling = pack({ partner: AUTHORITY, id: "RuleGhost", received: 120 }, [
    ["RULING", "RuleGhost", "1", ISSUER, HANDOVER, "0".repeat(64), "confirm", "ghost fingerprint"],
  ], "\n");
  const sources = [
    readChunks("MainStation", [world.bytes.main]),
    readChunks("SubVenue", [world.bytes.venue]),
    readChunks("CityDesk", [world.bytes.city]),
    readChunks("Rulings", [badRuling]),
  ];
  const resolution = resolveDisputes(catalogue, sources, 120);
  const dispute = resolution.views.find(view => view.key === `${ISSUER}/${HANDOVER}`)!;
  assert.equal(dispute.state, "open");
  const ghost = resolution.rulings.find(record => record.key === "RuleGhost")!;
  assert.equal(ghost.status, "ineffective");
  assert.match(ghost.detail ?? "", /neither sealed original/);
});

test("reports are invariant to read width and to every CSV byte split of the notice stream", async t => {
  const world = await makeWorld("ruled-main");
  t.after(world.close);
  const narrow = await compute({ ...world.inputs, width: 1 }, 120);
  const wide = await compute({ ...world.inputs, width: 8192 }, 120);
  assert.deepEqual(narrow, wide);

  const noticeBytes = world.bytes.rulings!;
  const whole = readChunks("Rulings", [noticeBytes]);
  const byteAtATime = readChunks("Rulings", Array.from(noticeBytes, byte => Buffer.from([byte])));
  assert.deepEqual(byteAtATime, whole);
  for (let index = 0; index <= noticeBytes.length; index += 37) {
    const split = readChunks("Rulings", [noticeBytes.subarray(0, index), noticeBytes.subarray(index)]);
    assert.deepEqual(split, whole);
  }
});

test("compare between the frozen day archive and the ruled period shows the outcome change and new intake", async t => {
  const day = await makeDayWorld(1);
  t.after(day.close);
  const ruled = await makeWorld("ruled-main", 7);
  t.after(ruled.close);
  const dayReport = join(day.directory, "day.json");
  const ruledReport = join(ruled.directory, "ruled.json");
  await issue(day.inputs, 100, dayReport);
  await issue(ruled.inputs, 120, ruledReport);
  const changes = await compare(dayReport, ruledReport);
  const shown = changes.screenings.find(row => row.id === "DisputeShow");
  assert.equal(shown?.change, "outcome");
  assert.equal(shown?.before?.outcome, "refused");
  assert.equal(shown?.after?.outcome, "allocated");
  assert.ok(changes.intake.some(row => row.receipt === `${AUTHORITY}/RuleNoticeMain` && !row.previous.length));
});
