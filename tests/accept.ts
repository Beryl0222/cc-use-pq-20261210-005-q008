import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { compare } from "../src/reports/changes.js";
import { inspectIntake } from "../src/reports/intake.js";
import { boardPolicy, choice, delivery, fixture, grant, request, rulingDelivery } from "./fixtures.js";

const work = await fixture();
try {
  const before = work.local("at-85.json");
  const after = work.local("at-100.json");
  const early = await issue({ ...work.inputs, width: 1 }, 85, before);
  const later = await issue({ ...work.inputs, width: 7 }, 100, after);
  assert.equal(early.report.screenings[0].selected, "Afternoon");
  assert.equal(later.report.screenings[0].selected, "Morning");
  assert.deepEqual(later.report.summary.counts, { allocated: 2, refused: 0, received_later: 0 });
  assert.equal((await verify(before, work.inputs)).verified, true);
  assert.equal((await verify(after, work.inputs)).verified, true);
  const citation = await evidence(after, work.inputs.manifest, "First");
  assert.equal(citation.records.length, 2);
  assert.match(citation.records[0].text, /首映/);
  const change = await compare(before, after);
  const cancellation = await inspectIntake(after, "NorthStudio", "Withdraw");
  assert.deepEqual(change.screenings.map(row => row.change), ["slot", "outcome"]);
  assert.equal(cancellation.filings[0].prior?.delivery, "Notice");

  const dispute = await fixture();
  try {
    await dispute.json("policy.json", boardPolicy);
    await dispute.json("programme.json", { requests: [
      request("Screening", { received: 50, choices: [choice("Slot", 120)] }),
    ], bookings: [] });
    const north = delivery("NorthStudio", "Split", 50, [grant("RiverOne", 1, { count: 1, begin: 100, end: 190 })]);
    const south = delivery("NorthStudio", "Split", 50, [grant("RiverOne", 1, { count: 1, begin: 100, end: 175 })]);
    const cityCopy = delivery("CityUnit", "CityOriginal", 45, [grant("CityFull")]);
    const raw = Buffer.concat([north, south, cityCopy]);
    await writeFile(dispute.local("receipts.csv"), raw);
    await dispute.json("manifest.json", { sources: [{ label: "Intake", file: "receipts.csv" }] });
    const contested = await issue({ ...dispute.inputs, width: 1 }, 60, dispute.local("contested.json"));
    assert.equal(contested.report.disputes[0].state, "open");
    const refused = contested.report.screenings[0];
    assert.equal(refused.outcome, "refused");
    assert.deepEqual(refused.attempts.map(row => row.code), ["rights_disputed"]);
    const originals = await evidence(dispute.local("contested.json"), dispute.inputs.manifest, "Screening",
      { partner: "NorthStudio", delivery: "Split" });
    assert.deepEqual(originals.disputes[0].candidates.map(row => row.end - row.start).sort((a, b) => a - b),
      [Math.min(north.length, south.length), Math.max(north.length, south.length)]);
    const chosen = contested.report.disputes[0].candidates.find(row => row.end !== north.length)!;
    const notice = rulingDelivery("Confirm", 61, "confirm", `NorthStudio/Split/${chosen.sha}`);
    const decided = Buffer.concat([raw, notice]);
    await writeFile(dispute.local("receipts.csv"), decided);
    const settled = await issue(dispute.inputs, 61, dispute.local("settled.json"));
    assert.equal(settled.report.disputes[0].state, "confirmed");
    assert.equal(settled.report.screenings[0].outcome, "allocated");
    assert.equal((await verify(dispute.local("settled.json"), dispute.inputs)).verified, true);
    const review = await evidence(dispute.local("settled.json"), dispute.inputs.manifest, "Screening",
      { partner: "NorthStudio", delivery: "Split" });
    assert.ok(review.records.some(row => row.text.startsWith("RULING,R1,1,confirm,")));
    const shift = await compare(dispute.local("contested.json"), dispute.local("settled.json"));
    assert.deepEqual(shift.screenings.map(row => [row.id, row.change]), [["Screening", "outcome"]]);
    console.log(JSON.stringify({
      festival: early.report.festival,
      firstIssue: { cutoff: 85, selection: early.report.screenings[0].selected },
      secondIssue: { cutoff: 100, selection: later.report.screenings[0].selected },
      dispute: { at60: contested.report.disputes[0].state, at61: settled.report.disputes[0].state },
      verified: true, differences: change.screenings.map(row => row.change), citations: citation.records.length,
      disputeCitations: review.records.length,
    }));
  } finally {
    await dispute.close();
  }
} finally {
  await work.close();
}
