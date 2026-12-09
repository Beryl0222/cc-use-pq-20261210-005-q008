import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compute, fingerprint, issue, readSeal, verify } from "../src/reports/archive.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { choice, fixture, policy, request } from "./fixtures.js";

const run = promisify(execFile);
const cli = (args: string[]) => run(process.execPath, ["dist/src/cli.js", ...args]);

test("the same report can be recomputed at 1-byte and 8192-byte boundaries", async t => {
  const work = await fixture();
  t.after(work.close);
  const original = await issue(work.inputs, 100, work.local("issued.json"));
  const narrow = await compute({ ...work.inputs, width: 1 }, 100);
  assert.deepEqual(narrow, original.report);
  assert.equal(narrow.summary.counts.allocated, 2);
  assert.equal(narrow.screenings[0].selected, "Morning");
  assert.equal(narrow.handovers[0].declaredCount, 4);
  assert.ok(narrow.handovers[0].findings.every(row => row.state === "consistent"));
  const verified = await verify(work.local("issued.json"), { ...work.inputs, width: 3 });
  assert.equal(verified.verified, true);
  assert.equal(verified.checksum, original.checksum);
  assert.equal(verified.cutoff, 100);
  assert.equal(verified.requests, 2);
});

test("issued decisions are write-once under concurrent operators", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("issued.json");
  const issued = await Promise.allSettled([issue(work.inputs, 85, target), issue(work.inputs, 100, target)]);
  const successes = issued.flatMap(value => value.status === "fulfilled" ? [value.value] : []);
  const failures = issued.flatMap(value => value.status === "rejected" ? [value.reason] : []);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, "EEXIST");
  const original = await readSeal(target);
  assert.equal(original.checksum, successes[0].checksum);
  await assert.rejects(issue(work.inputs, 100, target), /EEXIST/);
  assert.deepEqual(await readSeal(target), original);
});

test("report verification binds both policy and programme without trusting JSON property order", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("issued.json");
  const original = await issue(work.inputs, 100, target);
  await work.json("policy.json", { ...policy, rooms: policy.rooms.slice().reverse() });
  assert.equal((await verify(target, work.inputs)).checksum, original.checksum);
  await work.json("policy.json", { ...policy, rooms: policy.rooms.map(room =>
    room.id === "Gallery" ? { ...room, capacity: room.capacity + 1 } : room) });
  await assert.rejects(verify(target, work.inputs), /policy differs/);
  await work.json("policy.json", policy);
  await work.json("programme.json", { requests: [request("First", { choices: [choice("New", 114)] })], bookings: [] });
  await assert.rejects(verify(target, work.inputs), /programme differs/);
  await work.json("programme.json", work.programme);
  assert.equal((await verify(target, work.inputs)).checksum, original.checksum);
  await work.json("tampered.json", { ...original, report: { ...original.report, cutoff: 99 } });
  await assert.rejects(readSeal(work.local("tampered.json")), /checksum disagrees/);
  const edited = { ...original.report, usage: [] };
  await work.json("tampered.json", { checksum: fingerprint(edited), report: edited });
  await assert.rejects(verify(work.local("tampered.json"), work.inputs), /recomputed decisions/);
});

test("evidence follows current byte ranges and declines to cite a changed file", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("evidence.json");
  const report = await issue(work.inputs, 100, target);
  const receipt = await evidence(target, work.inputs.manifest, "First");
  assert.equal(receipt.checksum, report.checksum);
  assert.equal(receipt.decision.selected, "Morning");
  assert.equal(receipt.records.length, 2);
  for (const row of receipt.records) {
    assert.equal(row.file, "Intake");
    assert.equal(row.text, work.bytes.subarray(row.start, row.end).toString());
    assert.ok(row.text.startsWith("GRANT,"));
    assert.ok(row.end > row.start);
  }
  assert.ok(receipt.records[0].text.includes("第二行"));
  await assert.rejects(evidence(target, work.inputs.manifest, "Unknown"), /absent/);
  const altered = Buffer.from(work.bytes);
  altered[4] = 0x2c === altered[4] ? 0x3a : 0x2c;
  await writeFile(work.local("receipts.csv"), altered);
  await assert.rejects(evidence(target, work.inputs.manifest, "First"), /digest changed/);
  await assert.rejects(verify(target, work.inputs), /delivery files differ/);
  await writeFile(work.local("receipts.csv"), work.bytes);
  assert.equal((await evidence(target, work.inputs.manifest, "First")).records.length, 2);
});

test("historical reports explain the effect of a later cancellation and intake", async t => {
  const work = await fixture();
  t.after(work.close);
  const old = work.local("at-85.json");
  const latest = work.local("at-100.json");
  const first = await issue(work.inputs, 85, old);
  const next = await issue(work.inputs, 100, latest);
  assert.equal(first.report.screenings[0].selected, "Afternoon");
  assert.equal(next.report.screenings[0].selected, "Morning");
  const changes = await compare(old, latest);
  assert.equal(changes.programmeChanged, false);
  assert.equal(changes.policyChanged, false);
  assert.deepEqual(changes.screenings.map(row => [row.id, row.change]), [["First", "slot"], ["Second", "outcome"]]);
  assert.ok(changes.intake.some(row => row.receipt === "NorthStudio/Withdraw" && !row.previous.length));
  assert.ok(changes.licenceUsage.some(row => row.reference === "NorthStudio/grant/RiverLater" && row.before === 0 && row.after === 1));
  const holdNotice = await inspectIntake(old, "NorthStudio", "Notice");
  assert.equal(holdNotice.receipts[0].status, "received");
  assert.equal(holdNotice.filings[0].outcome, "applied");
  assert.equal(holdNotice.screenings[0].usages[0].state, "held");
  const cancellation = await inspectIntake(latest, "NorthStudio", "Withdraw");
  assert.equal(cancellation.filings[0].outcome, "cancelled");
  assert.equal(cancellation.filings[0].prior?.delivery, "Notice");
  assert.deepEqual(cancellation.screenings, []);
  await assert.rejects(inspectIntake(old, "NorthStudio", "Withdraw"), /absent/);
  await assert.rejects(compare(latest, old), /receipt order/);
  assert.equal((await readSeal(old)).checksum, first.checksum);
});

test("an edited programme can be issued as a second document at the same cutoff", async t => {
  const work = await fixture();
  t.after(work.close);
  const prior = work.local("previous.json");
  const present = work.local("revised.json");
  await issue(work.inputs, 100, prior);
  await work.json("programme.json", { bookings: [], requests: [
    request("First", { track: "caption", choices: [choice("New", 110)] }),
    request("Added", { choices: [choice("Late", 150)] }),
  ] });
  const revised = await issue(work.inputs, 100, present);
  const changes = await compare(prior, present);
  assert.deepEqual(changes.screenings.map(row => [row.id, row.change]), [
    ["Added", "added"], ["First", "outcome"], ["Second", "removed"],
  ]);
  assert.equal(changes.programmeChanged, true);
  assert.equal(changes.to.checksum, revised.checksum);
  assert.equal(revised.report.screenings.find(row => row.id === "First")?.attempts[0].code, "rights_missing");
});

test("CLI returns complete documents, rejects flags and preserves the issued file", async t => {
  const work = await fixture();
  t.after(work.close);
  const common = ["--policy", work.inputs.policy, "--programme", work.inputs.programme, "--manifest", work.inputs.manifest];
  const target = work.local("official.json");
  const preview = JSON.parse((await cli(["preview", ...common, "--cutoff", "100"])).stdout);
  assert.equal(preview.screenings.length, 2);
  const issued = await cli(["issue", ...common, "--cutoff", "100", "--output", target]);
  assert.equal(JSON.parse(issued.stdout).requests, 2);
  const prior = await readFile(target);
  const checked = await cli(["verify", ...common, "--report", target, "--width", "2"]);
  assert.equal(JSON.parse(checked.stdout).verified, true);
  await assert.rejects(cli(["preview", ...common, "--cutoff", "9", "--cutoff", "100"]), /repeated option/);
  await assert.rejects(cli(["preview", ...common, "--cutoff", "100", "--width", "0"]), /bounds/);
  await assert.rejects(cli(["verify", ...common, "--report", target, "--cutoff", "9"]), /Unknown option/);
  await assert.rejects(cli(["issue", ...common, "--cutoff", "90", "--output", target]), /EEXIST/);
  assert.deepEqual(await readFile(target), prior);
});

test("an independent handover change invalidates a prior verification without editing CSV", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("prior.json");
  await issue(work.inputs, 100, target);
  const original = JSON.parse(await readFile(work.local("handover.json"), "utf8"));
  const edited = { ...original, receipts: original.receipts.map((row: { delivery: string; records: number }) =>
    row.delivery === "NorthOriginal" ? { ...row, records: row.records + 1 } : row) };
  await work.json("handover.json", edited);
  const recomputed = await compute(work.inputs, 100);
  assert.equal(recomputed.handovers[0].findings[0].state, "changed");
  assert.equal(recomputed.summary.counts.allocated, 2);
  await assert.rejects(verify(target, work.inputs), /handovers differ/);
  const noManifest = { sources: [{ label: "Intake", file: "receipts.csv" }] };
  await work.json("manifest.json", noManifest);
  const without = await compute(work.inputs, 100);
  assert.equal(without.handovers[0].attached, false);
  assert.equal(without.handovers[0].declaredCount, 0);
  assert.ok(without.handovers[0].findings.every(row => row.state === "unlisted"));
  assert.deepEqual(without.screenings, recomputed.screenings);
});

test("intake inspection distinguishes a declaration without a received delivery", async t => {
  const work = await fixture();
  t.after(work.close);
  const original = JSON.parse(await readFile(work.local("handover.json"), "utf8"));
  const added = { partner: "CityUnit", delivery: "Unreceived", received: 72,
    digest: "0".repeat(64), records: 1 };
  await work.json("handover.json", { ...original, deliveryCount: original.deliveryCount + 1,
    receipts: [...original.receipts, added] });
  const target = work.local("issued.json");
  const current = await issue(work.inputs, 100, target);
  const intake = await inspectIntake(target, "CityUnit", "Unreceived");
  assert.equal(intake.cutoff, 100);
  assert.deepEqual(intake.receipts, []);
  assert.deepEqual(intake.filings, []);
  assert.deepEqual(intake.screenings, []);
  assert.equal(intake.findings[0].state, "missing");
  assert.equal(intake.findings[0].received, 72);
  assert.equal(intake.findings[0].file, "Intake");
  assert.equal(intake.checksum, current.checksum);
});
