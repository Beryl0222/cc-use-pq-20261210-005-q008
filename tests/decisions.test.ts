import assert from "node:assert/strict";
import { test } from "node:test";
import { digest } from "../src/exchange/csv.js";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { deskSummary } from "../src/screening/summary.js";
import { cancel, choice, city, delivery, grant, hold, initial, pause, policy, request, withdrawal } from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);

test("revisions are continuous, receipt-ordered and never available in an earlier view", () => {
  const later = north("Amend", 59, [grant("First", 2, { end: 195 })]);
  const gap = north("Premature", 49, [grant("First", 3, { end: 199 })]);
  const other = north("OtherScope", 62, [grant("First", 3, { district: "East" })]);
  const cut = north("Withdrawn", 65, [cancel("First", 3)]);
  const restart = north("Renew", 67, [grant("First", 4)]);
  const filing = north("Original", 41, [grant("First")]);
  const inputs = [source("Later", later, gap, other, restart), source("First", filing, cut)];
  const early = replay(catalogue, inputs, 58);
  assert.deepEqual(early.decisions.map(row => row.outcome), ["applied", "gap"]);
  assert.equal(early.grants[0].version, 1);
  assert.equal(early.grants[0].end, 190);
  const after = replay(catalogue, inputs, 63);
  assert.deepEqual(after.decisions.map(row => row.outcome), ["applied", "gap", "revised", "changed_scope"]);
  assert.equal(after.grants[0].end, 195);
  assert.equal(after.decisions[2].prior?.delivery, "Original");
  const cancelled = replay(catalogue, inputs, 66);
  assert.deepEqual(cancelled.grants, []);
  assert.equal(cancelled.decisions[4].outcome, "cancelled");
  const restored = replay(catalogue, inputs, 67);
  assert.equal(restored.grants[0].version, 4);
  assert.equal(restored.decisions[5].prior?.delivery, "Withdrawn");
  assert.equal(restored.decisions[5].outcome, "revised");
});

test("byte-identical files share a receipt; competing copies mean neither can grant", () => {
  const same = [source("Second", initial), source("First", initial)];
  const imported = replay(catalogue, same, 40);
  assert.equal(imported.grants.length, 2);
  assert.deepEqual(imported.sources.map(row => [row.file, row.status]), [["First", "received"], ["Second", "repeat"]]);
  assert.ok(imported.grants.every(row => row.origin.file === "First"));
  assert.deepEqual(replay(catalogue, same.slice().reverse(), 40), imported);
  const competing = north("NorthOriginal", 41, [grant("Alternate")]);
  const early = replay(catalogue, [same[1], source("Other", competing)], 40);
  assert.equal(early.grants.length, 2);
  const blocked = replay(catalogue, [same[1], source("Other", competing)], 41);
  assert.equal(blocked.grants.length, 0);
  assert.ok(blocked.sources.every(row => row.status === "competing"));
  assert.deepEqual(blocked.decisions, []);
});

test("a same-minute filing contest does not pick a winner by label or arrival order", () => {
  const baseline = north("Original", 40, [grant("One")]);
  const longer = north("A", 44, [grant("One", 2, { end: 220 })]);
  const shorter = north("Z", 44, [grant("One", 2, { end: 175 })]);
  const later = north("Next", 46, [grant("One", 2, { end: 211 })]);
  const files = [source("A", shorter), source("B", longer), source("C", baseline, later)];
  const uncertain = replay(catalogue, files, 44);
  assert.equal(uncertain.grants[0].end, 190);
  assert.deepEqual(uncertain.decisions.map(row => row.outcome), ["applied", "conflict", "conflict"]);
  const settled = replay(catalogue, files.slice().reverse(), 46);
  assert.equal(settled.grants[0].end, 211);
  assert.equal(settled.decisions[3].prior?.delivery, "Original");
  assert.equal(settled.grants[0].origin.delivery, "Next");
});

test("authority is bounded by catalogue, track and origin even if the data closes", () => {
  const alien = delivery("Intruder", "Outside", 30, [grant("One")]);
  const guest = delivery("GuestArchive", "Guest", 31, [grant("One"), cancel("One", 1)]);
  const falseTrack = north("WrongTrack", 32, [grant("New", 1, { track: "missing" })]);
  const wrongDistrict = north("WrongDistrict", 33, [grant("Unknown", 1, { district: "South" })]);
  const invalidEdition = north("WrongVersion", 34, [grant("Unknown", 1, { edition: "Unknown" })]);
  const full = source("Intake", alien, guest, falseTrack, wrongDistrict, invalidEdition, initial);
  const registry = replay(catalogue, [full], 90);
  assert.equal(registry.sources[0].status, "unknown_partner");
  assert.equal(registry.decisions[0].detail, "partner cannot file for this edition");
  assert.equal(registry.decisions[1].outcome, "missing_target");
  assert.equal(registry.decisions[2].detail, "edition has no such track");
  assert.equal(registry.decisions[3].detail, "district is unregistered");
  assert.equal(registry.decisions[4].detail, "partner cannot file for this edition");
  assert.equal(registry.grants.length, 2);
});

test("attempts are evaluated without consuming scarce rights until chosen", () => {
  const requests = [
    request("Second", { priority: 1, choices: [choice("Another", 170)] }),
    request("First", { choices: [choice("Busy", 112), choice("Free", 165)] }),
    request("Third", { priority: 1, received: 95, choices: [choice("OtherRoom", 113, "SmallHall")] }),
  ];
  const programme = readProgramme({ requests, bookings: [{ id: "Workshop", room: "Gallery", begin: 99, end: 165 }] }, catalogue);
  const scope = replay(catalogue, [source("Intake", initial, delivery("CityUnit", "Extended", 45, [grant("CityFull", 1, { end: 220 })]))], 100);
  const answers = allocate(catalogue, programme, scope, 100);
  assert.deepEqual(answers.decisions.map(row => row.id), ["First", "Second", "Third"]);
  const [first, second, third] = answers.decisions;
  assert.equal(first.selected, "Free");
  assert.deepEqual(first.attempts.map(row => row.code), ["room_busy", "available"]);
  assert.equal(first.attempts[0].conflicts?.[0].id, "Workshop");
  assert.equal(first.attempts[0].holders?.[1].selected?.used, 0);
  assert.equal(first.attempts[1].holders?.[1].selected?.used, 0);
  assert.equal(second.attempts[0].conflicts?.[0].id, "First");
  assert.equal(second.selected, undefined);
  assert.equal(third.outcome, "allocated");
  assert.equal(third.attempts[0].holders?.[1].selected?.reference, "NorthStudio/grant/RiverOne");
  assert.deepEqual(answers.usage, [
    { reference: "CityUnit/grant/CityFull", count: 2 },
    { reference: "NorthStudio/grant/RiverLater", count: 1 },
    { reference: "NorthStudio/grant/RiverOne", count: 1 },
  ]);
  const summary = deskSummary(answers.decisions);
  assert.deepEqual(summary.counts, { allocated: 2, refused: 1, received_later: 0 });
  assert.deepEqual(summary.affectedRequests, [{ code: "room_busy", requests: ["Second"] }]);
  assert.deepEqual(summary.rooms, [
    { room: "Gallery", screenings: 1, minutes: 30 },
    { room: "SmallHall", screenings: 1, minutes: 30 },
  ]);
});

test("co-holders, overlapping holds, usage and audience limits have distinct causes", () => {
  const base = north("Limit", 42, [grant("Whole", 1, { count: 1 })]);
  const partner = delivery("CityUnit", "CityStrict", 43, [grant("CityTight", 1, { seats: 16 })]);
  const programme = readProgramme({ requests: [
    request("Priority", { priority: 5, choices: [choice("Block", 114), choice("After", 150)] }),
    request("Spend", { choices: [choice("Early", 101, "SmallHall")] }),
    request("Crowd", { seats: 20, choices: [choice("CrowdChoice", 101)] }),
    request("Later", { received: 92 }),
  ], bookings: [] }, catalogue);
  const early = allocate(catalogue, programme, replay(catalogue, [source("Intake", base, partner, pause, withdrawal)], 85), 85);
  assert.equal(early.decisions[0].attempts[0].code, "held");
  assert.equal(early.decisions[0].attempts[0].holds?.[0].origin.delivery, "Notice");
  assert.equal(early.decisions[0].selected, "After");
  const crowd = early.decisions.find(row => row.id === "Crowd")!;
  assert.deepEqual(crowd.attempts[0].holders?.map(row => row.reason), ["seats", "exhausted"]);
  assert.equal(crowd.attempts[0].code, "held");
  const spend = early.decisions.find(row => row.id === "Spend")!;
  assert.equal(spend.attempts[0].holders?.[1].reason, "exhausted");
  assert.equal(early.decisions.find(row => row.id === "Later")?.outcome, "received_later");
  const late = allocate(catalogue, programme, replay(catalogue, [source("Intake", base, partner, pause, withdrawal)], 100), 100);
  assert.equal(late.decisions[0].selected, "Block");
  assert.deepEqual(late.decisions[0].attempts[0].holds, []);
  assert.equal(late.decisions.find(row => row.id === "Later")?.outcome, "refused");
});

test("slot candidates enforce material, venue, capacity and half-open boundaries", () => {
  const programme = readProgramme({ requests: [
    request("UnknownVersion", { edition: "Absent", choices: [choice("One", 100)] }),
    request("SlotChecks", { choices: [choice("UnknownRoom", 100, "Absent"), choice("RoomSmall", 100, "SmallHall"),
      choice("Early", 87), choice("EndAtWindow", 150)], earliest: 90, latest: 180, seats: 20 }),
    request("UnknownTrack", { track: "caption", choices: [choice("NoTrack", 120, "SmallHall")] }),
  ], bookings: [{ id: "Previous", room: "Gallery", begin: 100, end: 150 }] }, catalogue);
  const scope = replay(catalogue, [source("Intake", initial, city)], 100);
  const screening = allocate(catalogue, programme, scope, 100);
  assert.deepEqual(screening.decisions.map(row => row.id), ["SlotChecks", "UnknownTrack", "UnknownVersion"]);
  assert.deepEqual(screening.decisions[0].attempts.map(row => row.code),
    ["room_unknown", "room_capacity", "outside_window", "available"]);
  assert.equal(screening.decisions[0].attempts.at(-1)?.end, 180);
  assert.equal(screening.decisions[1].attempts[0].code, "track_unavailable");
  assert.equal(screening.decisions[2].attempts[0].code, "edition_unknown");
  assert.throws(() => readProgramme({ requests: [request("Same"), request("Same")], bookings: [] }, catalogue), /duplicate/);
  assert.throws(() => readProgramme({ requests: [request("Repeated", {
    choices: [choice("A", 100), choice("B", 100)],
  })], bookings: [] }, catalogue), /room and start/);
});

const adjudicate = (id: string, received: number, rows: string[][]) => delivery("Board", id, received, rows);
const sha = (bytes: Buffer) => readChunks("Probe", [bytes]).deliveries[0].sha;
const confirm = (key: string, version: number, target: string, partner = "NorthStudio", handover = "Split", note = "Original is authoritative") =>
  ["RULING", key, String(version), "confirm", `${partner}/${handover}/${target}`, note];
const revoke = (key: string, version: number, target: string, note = "Ruling withdrawn") =>
  ["RULING", key, String(version), "revoke", `NorthStudio/Split/${target}`, note];

function disputedPolicy() {
  return readPolicy({ ...policy, adjudicators: ["Board"] });
}

function contest(digest: string, end: number) {
  return delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end })]);
}

test("two complete originals under one handover number disagree until an adjudicator names one", () => {
  const court = disputedPolicy();
  const earlier = contest("", 190);
  const later = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 175 })]);
  const files = [source("North", earlier), source("South", later)];
  const open = replay(court, files, 60);
  assert.equal(open.disputes.length, 1);
  assert.deepEqual(open.disputes[0].candidates.map(row => row.sha).sort(), [sha(earlier), sha(later)].sort());
  assert.equal(open.disputes[0].state, "open");
  assert.deepEqual(open.grants, []);
  assert.ok(open.sources.every(row => row.status === "competing"));
  const ruling = adjudicate("Ruling", 61, [confirm("R1", 1, sha(later))]);
  const ruled = replay(court, [...files, source("Board", ruling)], 61);
  assert.equal(ruled.disputes[0].state, "confirmed");
  assert.equal(ruled.disputes[0].confirmed, sha(later));
  assert.equal(ruled.grants[0].end, 175);
  assert.equal(ruled.grants[0].origin.delivery, "Split");
  assert.deepEqual(ruled.sources.map(row => [row.file, row.status]),
    [["Board", "received"], ["North", "overruled"], ["South", "confirmed"]]);
});

test("a later correction is not visible before its receipt minute", () => {
  const court = disputedPolicy();
  const first = contest("", 175);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const ruling = adjudicate("Ruling", 70, [confirm("R1", 1, sha(second))]);
  const files = [source("North", first), source("South", second), source("Board", ruling)];
  const before = replay(court, files, 60);
  assert.equal(before.grants.length, 0);
  assert.equal(before.disputes[0].rulings.length, 0);
  const after = replay(court, files, 70);
  assert.equal(after.grants[0].end, 190);
});

test("rulings must be issued by an adjudicator and point at bytes actually received", () => {
  const court = disputedPolicy();
  const first = contest("", 175);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const stranger = delivery("CityUnit", "Imposter", 62, [confirm("R1", 1, sha(second))]);
  const invented = adjudicate("Invented", 63, [confirm("R2", 1, "f".repeat(64))]);
  const wrongName = adjudicate("Mismatch", 64, [confirm("R3", 1, sha(second), "NorthStudio", "Elsewhere")]);
  const files = [source("North", first), source("South", second),
    source("City", stranger), source("Board", invented, wrongName)];
  const registry = replay(court, files, 70);
  assert.equal(registry.disputes[0].state, "open");
  assert.deepEqual(registry.grants, []);
  const outcomes = registry.decisions.map(row => row.outcome);
  assert.ok(outcomes.includes("unauthorized"));
  assert.ok(outcomes.includes("unmatched"));
});

test("a revocation restores the dispute, and a fresh confirmation settles it again", () => {
  const court = disputedPolicy();
  const first = contest("", 175);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const settle = adjudicate("Settle", 60, [confirm("R1", 1, sha(first))]);
  const undo = adjudicate("Undo", 65, [revoke("R1", 2, sha(first))]);
  const again = adjudicate("Again", 68, [confirm("R1", 3, sha(second))]);
  const base = [source("North", first), source("South", second), source("Board", settle, undo)];
  const withdrawn = replay(court, base, 65);
  assert.equal(withdrawn.disputes[0].state, "conflict");
  assert.equal(withdrawn.disputes[0].confirmed, null);
  assert.deepEqual(withdrawn.grants, []);
  assert.deepEqual(withdrawn.sources.filter(row => row.file !== "Board").map(row => row.status),
    ["competing", "competing"]);
  const settled = replay(court, [...base, source("Return", again)], 68);
  assert.equal(settled.grants[0].end, 190);
  assert.equal(settled.disputes[0].rulings.at(-1)?.outcome, "confirmed");
});

test("simultaneous confirmations that disagree keep the receipt in dispute", () => {
  const court = disputedPolicy();
  const first = contest("", 175);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const right = adjudicate("Right", 60, [confirm("A", 1, sha(first))]);
  const left = adjudicate("Left", 60, [confirm("B", 1, sha(second))]);
  const files = [source("North", first), source("South", second), source("Board", right, left)];
  const registry = replay(court, files, 65);
  assert.equal(registry.disputes[0].state, "open");
  assert.deepEqual(registry.grants, []);
  assert.equal(registry.disputes[0].confirmed, null);
  assert.deepEqual(registry.disputes[0].rulings.map(row => row.outcome), ["conflict", "conflict"]);
  assert.equal(registry.decisions.filter(row => row.outcome === "conflict").length, 2);
});

test("a matching repeat copy is not a dispute and an unclosed notice does not settle one", () => {
  const court = disputedPolicy();
  const original = delivery("NorthStudio", "Split", 50, [grant("Shared")]);
  const repeat = source("Mirror", original);
  const settled = replay(court, [source("North", original), repeat], 55);
  assert.deepEqual(settled.disputes, []);
  assert.deepEqual(settled.sources.map(row => row.status), ["received", "repeat"]);
  assert.equal(settled.grants.length, 1);

  const first = contest("", 175);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const notice = adjudicate("Truncated", 60, [confirm("R1", 1, sha(second))]);
  const cut = notice.lastIndexOf("CLOSE");
  const broken = notice.subarray(0, cut);
  const files = [source("North", first), source("South", second), source("Board", broken)];
  const registry = replay(court, files, 65);
  assert.equal(registry.disputes[0].state, "open");
  assert.deepEqual(registry.grants, []);
});

test("a second original arriving later turns an applied grant back into a dispute", () => {
  const court = disputedPolicy();
  const first = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 175 })]);
  const second = delivery("NorthStudio", "Split", 52, [grant("Shared", 1, { end: 190 })]);
  const alone = replay(court, [source("North", first)], 51);
  assert.deepEqual(alone.disputes, []);
  assert.equal(alone.grants.length, 1);
  const both = replay(court, [source("North", first), source("South", second)], 52);
  assert.equal(both.disputes[0].state, "open");
  assert.deepEqual(both.grants, []);
  assert.ok(both.decisions.every(row => row.outcome === "applied"));
});

test("rulings follow their issuing partner and handover, not a shared numbering", () => {
  const court = disputedPolicy();
  const northA = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 175 })]);
  const northB = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const cityA = delivery("CityUnit", "Split", 51, [grant("CityFull", 1, { end: 175 })]);
  const cityB = delivery("CityUnit", "Split", 51, [grant("CityFull", 1, { end: 190 })]);
  const files = [source("N1", northA), source("N2", northB), source("C1", cityA), source("C2", cityB)];
  const ruling = adjudicate("Ruling", 60, [confirm("R1", 1, sha(cityA), "CityUnit", "Split")]);
  const early = replay(court, [...files, source("Board", ruling)], 59);
  assert.deepEqual(early.disputes.map(row => row.state), ["open", "open"]);
  assert.deepEqual(early.grants, []);
  const registry = replay(court, [...files, source("Board", ruling)], 60);
  const north = registry.disputes.find(row => row.partner === "NorthStudio")!;
  const city = registry.disputes.find(row => row.partner === "CityUnit")!;
  assert.equal(north.state, "open");
  assert.equal(city.state, "confirmed");
  assert.equal(city.confirmed, sha(cityA));
  assert.deepEqual(registry.grants.map(row => row.origin.partner), ["CityUnit"]);
});

test("a ruling that names a receipt nobody disputed is reported but changes nothing", () => {
  const court = disputedPolicy();
  const original = delivery("NorthStudio", "Plain", 50, [grant("Shared")]);
  const stray = adjudicate("Stray", 55, [confirm("R1", 1, sha(original), "NorthStudio", "Plain")]);
  const registry = replay(court, [source("North", original), source("Board", stray)], 60);
  assert.deepEqual(registry.disputes, []);
  assert.equal(registry.grants.length, 1);
  assert.ok(registry.decisions.some(row => row.outcome === "unmatched" && row.ref === "Board/ruling/R1"));
});

test("a ruling sandwiched between deliveries survives splits inside its multi-line reason", () => {
  const court = disputedPolicy();
  const first = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 175 })]);
  const second = delivery("NorthStudio", "Split", 50, [grant("Shared", 1, { end: 190 })]);
  const filler = delivery("CityUnit", "CityOriginal", 45, [grant("CityFull")]);
  const note = '理由含,逗号\r\n以及"引号"的第二行';
  const notice = delivery("Board", "Ruling", 60,
    [["RULING", "R1", "1", "confirm", `NorthStudio/Split/${sha(second)}`, note]]);
  const whole = Buffer.concat([first, notice, filler, second]);
  const expected = replay(court, [source("Intake", whole)], 60);
  assert.equal(expected.disputes[0].state, "confirmed");
  assert.equal(expected.disputes[0].confirmed, sha(second));
  const boundary = whole.indexOf(Buffer.from("逗号")) + 1;
  const parts = [whole.subarray(0, boundary), whole.subarray(boundary)];
  assert.deepEqual(replay(court, [source("Intake", ...parts)], 60), expected);
  assert.deepEqual(replay(court, [source("Intake", ...Array.from(whole, byte => Buffer.from([byte])))], 60), expected);
});
