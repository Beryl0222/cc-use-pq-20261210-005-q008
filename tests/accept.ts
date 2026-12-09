import assert from "node:assert/strict";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { compare } from "../src/reports/changes.js";
import { inspectIntake } from "../src/reports/intake.js";
import { fixture } from "./fixtures.js";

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
  console.log(JSON.stringify({
    festival: early.report.festival,
    firstIssue: { cutoff: 85, selection: early.report.screenings[0].selected },
    secondIssue: { cutoff: 100, selection: later.report.screenings[0].selected },
    verified: true, differences: change.screenings.map(row => row.change), citations: citation.records.length,
  }));
} finally {
  await work.close();
}
