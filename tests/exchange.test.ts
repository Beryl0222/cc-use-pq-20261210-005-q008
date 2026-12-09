import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks, pack, read } from "../src/exchange/delivery.js";
import { CSV, digest, encode, RECORD_LIMIT, type Row } from "../src/exchange/csv.js";
import { reconcile, readHandover, handoverFor } from "../src/exchange/handover.js";
import { loadExchange, manifest } from "../src/exchange/files.js";
import { delivery, initial, city, grant, fixture } from "./fixtures.js";
import { symlink, writeFile } from "node:fs/promises";

function decode(...parts: Buffer[]) {
  const rows: Row[] = [];
  const csv = new CSV(row => rows.push(row));
  for (const chunk of parts) csv.push(chunk);
  csv.finish();
  return rows;
}

test("every single split reproduces CRLF, UTF-8 and original citations", () => {
  const source = readChunks("Intake", [initial]);
  assert.equal(source.length, initial.length);
  assert.equal(source.sha, digest(initial));
  assert.equal(source.deliveries[0].valid, true);
  assert.equal(source.deliveries[0].entries[0].cells.at(-1), '首映, "合作"\r\n第二行');
  const origin = source.deliveries[0].entries[0].origin;
  assert.equal(origin.file, "Intake");
  assert.equal(origin.partner, "NorthStudio");
  assert.equal(origin.delivery, "NorthOriginal");
  const bytes = initial.subarray(origin.start, origin.end);
  assert.equal(origin.sha, digest(bytes));
  assert.ok(bytes.toString().endsWith("\r\n"));
  assert.deepEqual(readChunks("Intake", Array.from(initial, byte => Buffer.from([byte]))), source);
  for (let index = 0; index <= initial.length; index++) {
    assert.deepEqual(readChunks("Intake", [initial.subarray(0, index), initial.subarray(index)]), source);
  }
});

test("quoted punctuation and trailing empty fields remain unambiguous", () => {
  const raw = encode(["", 'second "cell"', "", "two\nlines", ""], "\r\n");
  const [row] = decode(raw.subarray(0, 2), raw.subarray(2, -1), raw.subarray(-1));
  assert.equal(row.ok, true);
  assert.equal(row.start, 0);
  assert.equal(row.end, raw.length);
  assert.equal(row.sha, digest(raw));
  if (row.ok) assert.deepEqual(row.cells, ["", 'second "cell"', "", "two\nlines", ""]);
  const quote = encode(['"', '""', '"\r"', "a"]);
  const [normal] = decode(quote);
  assert.ok(normal.ok);
  assert.deepEqual(normal.cells, ['"', '""', '"\r"', "a"]);
});

test("bad CSV rows fail by byte position and recover at a later normal row", () => {
  const invalid = [
    [Buffer.from('bad"word,tail\n'), "quote in unquoted field"],
    [Buffer.from('"a"extra\n'), "unexpected byte after closing quote"],
    [Buffer.from("a\rb\n"), "CR outside quotes must be followed by LF"],
    [Buffer.from([0xc0, 0xaf, 0x0a]), "record contains invalid UTF-8"],
    [Buffer.from(Array(65).fill("x").join(",") + "\n"), "too many fields"],
    [Buffer.from("t".repeat(RECORD_LIMIT) + "\n"), "record exceeds byte limit"],
  ] as const;
  const good = Buffer.from("ok,end\n");
  for (const [bad, explanation] of invalid) {
    const [first, second] = decode(bad.subarray(0, -1), Buffer.concat([bad.subarray(-1), good]));
    assert.equal(first.ok, false);
    if (!first.ok) assert.equal(first.reason, explanation);
    assert.equal(first.start, 0);
    assert.equal(first.end, bad.length);
    assert.equal(first.sha, digest(bad));
    assert.ok(second.ok);
    assert.equal(second.start, bad.length);
    assert.deepEqual(second.cells, ["ok", "end"]);
  }
});

test("unfinished records are reported once and cannot collect future bytes", () => {
  const raw = Buffer.from('"ambiguous\r\nrecord');
  const rows: Row[] = [];
  const csv = new CSV(row => rows.push(row));
  csv.push(raw.subarray(0, 4));
  csv.push(raw.subarray(4));
  csv.finish();
  csv.finish();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.ok, false);
  if (!row.ok) assert.equal(row.reason, "record truncated at EOF");
  assert.equal(row.end, raw.length);
  assert.throws(() => csv.push(Buffer.from("\n")), /closed/);
});

test("lack of closure cannot leak entries into a following valid delivery", () => {
  const ending = initial.lastIndexOf("CLOSE");
  const first = initial.subarray(0, ending);
  const bytes = Buffer.concat([first, city]);
  const source = readChunks("Weekend", [bytes.subarray(0, first.length + 4), bytes.subarray(first.length + 4)]);
  assert.equal(source.deliveries.length, 2);
  assert.equal(source.deliveries[0].valid, false);
  assert.equal(source.deliveries[0].end, first.length);
  assert.deepEqual(source.deliveries[0].entries, []);
  assert.match(source.deliveries[0].faults[0].reason, /closing absent/);
  assert.equal(source.deliveries[1].valid, true);
  assert.equal(source.deliveries[1].start, first.length);
  assert.equal(source.deliveries[1].entries[0].origin.partner, "CityUnit");
});

test("a forged row count and edited body never yield usable filings", () => {
  const alteredCount = Buffer.from(initial.toString().replace("CLOSE,2", "CLOSE,1"));
  const alteredBody = Buffer.from(initial.toString().replace("RiverOne", "RiverTwo"));
  const count = readChunks("Intake", [alteredCount]).deliveries[0];
  const digestFault = readChunks("Intake", [alteredBody]).deliveries[0];
  assert.equal(count.valid, false);
  assert.match(count.faults[0].reason, /count disagrees/);
  assert.equal(digestFault.valid, false);
  assert.match(digestFault.faults[0].reason, /digest disagrees/);
  assert.deepEqual(count.entries, digestFault.entries);
  assert.throws(() => pack({ partner: "A", id: "Batch", received: 1 }, [["CLOSE"]]), /nested/);
  assert.throws(() => encode(["x"], "\r"), /ending/);
});

test("handover reconciles the declared receipt, changed bytes and absent originals", () => {
  const origin = readChunks("Intake", [initial, city]);
  const handover = handoverFor(origin, 46);
  const declared = readHandover({ schema: "screening-handover/1", ...handover }, "Intake");
  const before = reconcile(origin, declared, 44);
  assert.equal(before.attached, false);
  assert.deepEqual(before.findings.map(row => row.state), ["unlisted"]);
  const complete = reconcile(origin, declared, 46);
  assert.equal(complete.declaredCount, 2);
  assert.equal(complete.observedCount, 2);
  assert.deepEqual(complete.findings.map(row => row.state), ["consistent", "consistent"]);
  const different = readChunks("Intake", [
    delivery("NorthStudio", "NorthOriginal", 40, [grant("SomethingElse")]),
    delivery("CityUnit", "Unexpected", 45, [grant("CityFull")]),
  ]);
  const report = reconcile(different, declared, 46);
  assert.deepEqual(report.findings.map(row => row.state), ["changed", "unlisted", "missing"]);
  assert.equal(report.findings[2].delivery, "CityOriginal");
  assert.equal(report.findings[2].start, undefined);
  assert.throws(() => readHandover({ schema: "screening-handover/1", ...handover }, "Wrong"), /label/);
  assert.throws(() => handoverFor(origin, 41), /future delivery/);
});

test("repeated intake is visible and separate files cannot escape their manifest", async t => {
  const work = await fixture();
  t.after(work.close);
  const original = readChunks("Intake", [initial]);
  const dup = readChunks("Intake", [initial, initial]);
  const result = reconcile(dup, handoverFor(original, 40), 50);
  assert.deepEqual(result.findings.map(row => row.state), ["duplicate", "duplicate"]);
  assert.throws(() => handoverFor(dup, 50), /duplicate/);
  assert.throws(() => manifest({ sources: [{ label: "A", file: "../read" }] }), /relative/);
  assert.throws(() => manifest({ sources: [{ label: "A", file: "x" }, { label: "A", file: "y" }] }), /duplicate/);
  await symlink("/etc/hosts", work.local("outside.csv"));
  await work.json("escaped.json", { sources: [{ label: "A", file: "outside.csv" }] });
  await assert.rejects(loadExchange(work.local("escaped.json"), 10), /outside/);
  await work.json("same.json", { sources: [{ label: "Intake", file: "receipts.csv", handover: "receipts.csv" }] });
  await assert.rejects(loadExchange(work.local("same.json"), 10), /separate files/);
  await assert.rejects(read("Intake", work.directory, 10), /bounded regular file/);
  await writeFile(work.local("empty.csv"), "");
  const empty = await read("Empty", work.local("empty.csv"), 1);
  assert.equal(empty.sha, digest(""));
  assert.deepEqual(empty.deliveries, []);
});
