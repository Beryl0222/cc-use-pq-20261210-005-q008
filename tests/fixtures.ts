import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";

export const policy = {
  festival: "Lantern",
  partners: ["NorthStudio", "CityUnit", "GuestArchive"],
  rooms: [
    { id: "Gallery", district: "River", capacity: 60, tracks: ["main", "caption"] },
    { id: "SmallHall", district: "River", capacity: 18, tracks: ["main"] },
    { id: "EastHall", district: "East", capacity: 80, tracks: ["caption", "main"] },
  ],
  films: [
    { id: "Reeds", title: "Reeds and canals", holders: ["NorthStudio", "CityUnit"],
      editions: [{ id: "Full", runtime: 30, tracks: ["main", "caption"] },
        { id: "Teaser", runtime: 8, tracks: ["main"] }] },
    { id: "Chalk", title: "Road chalk", holders: ["GuestArchive"],
      editions: [{ id: "Full", runtime: 25, tracks: ["main"] }] },
  ],
};

export function grant(key: string, version = 1, opts: {
  film?: string; edition?: string; district?: string; track?: string; use?: string; begin?: number;
  end?: number; seats?: number; count?: number; note?: string;
} = {}) {
  return ["GRANT", key, String(version), opts.film ?? "Reeds", opts.edition ?? "Full",
    opts.district ?? "River", opts.track ?? "main", opts.use ?? "public", String(opts.begin ?? 100),
    String(opts.end ?? 190), String(opts.seats ?? 40), String(opts.count ?? 3), opts.note ?? "Community screening"];
}

export function hold(key: string, version = 1, opts: { begin?: number; end?: number; district?: string } = {}) {
  return ["HOLD", key, String(version), "Reeds", "Full", opts.district ?? "River", "public",
    String(opts.begin ?? 114), String(opts.end ?? 145), "Projector review"];
}

export const cancel = (key: string, version: number, target = "grant") =>
  ["CANCEL", key, String(version), target, "Written cancellation"];

export const delivery = (partner: string, id: string, received: number, rows: string[][], ending = "\r\n") =>
  pack({ partner, id, received }, rows, ending);

export function request(id: string, fields: Partial<{
  film: string; edition: string; track: string; use: string; seats: number; received: number;
  priority: number; earliest: number; latest: number; choices: { id: string; room: string; start: number }[];
}> = {}) {
  return {
    id, film: "Reeds", edition: "Full", track: "main", use: "public", seats: 15, received: 74,
    priority: 3, earliest: 80, latest: 200,
    choices: [choice("Morning", 110), choice("Afternoon", 149)],
    ...fields,
  };
}

export const choice = (id: string, start: number, room = "Gallery") => ({ id, room, start });

export const initial = delivery("NorthStudio", "NorthOriginal", 40,
  [grant("RiverOne", 1, { count: 1, note: '首映, "合作"\r\n第二行' }), grant("RiverLater", 1, { begin: 145, end: 205 })]);
export const city = delivery("CityUnit", "CityOriginal", 45, [grant("CityFull")]);
export const pause = delivery("NorthStudio", "Notice", 83, [hold("Pause")]);
export const withdrawal = delivery("NorthStudio", "Withdraw", 96, [cancel("Pause", 2, "hold")]);

export const boardPolicy = { ...policy, adjudicators: ["Board"] };

export function rulingDelivery(id: string, received: number, action: "confirm" | "revoke", target: string, note = "Original is authoritative") {
  return delivery("Board", id, received, [["RULING", "R1", "1", action, target, note]]);
}

export async function fixture(overrides: { book?: unknown; bytes?: Buffer; withNotice?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "screening-desk-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  const programme = overrides.book ?? { requests: [
    request("First"), request("Second", { priority: 2, choices: [choice("Late", 150)] }),
  ], bookings: [] };
  const bytes = overrides.bytes ?? Buffer.concat([initial, city, pause, withdrawal]);
  const hasNotice = overrides.withNotice ?? true;
  const manifest = { sources: [{ label: "Intake", file: "receipts.csv",
    ...(hasNotice ? { handover: "handover.json" } : {}) }] };
  await Promise.all([json("policy.json", policy), json("programme.json", programme), json("manifest.json", manifest),
    writeFile(local("receipts.csv"), bytes)]);
  if (hasNotice) {
    const handover = handoverFor(readChunks("Intake", [bytes]), 96);
    await json("handover.json", { schema: "screening-handover/1", ...handover });
  }
  return { directory, local, json, bytes, policy, programme, manifest, inputs: {
    policy: local("policy.json"), programme: local("programme.json"), manifest: local("manifest.json"), width: 8192,
  }, close: () => rm(directory, { recursive: true, force: true }) };
}
