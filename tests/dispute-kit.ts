import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { choice, grant, policy, request } from "./fixtures.js";

/**
 * Synthetic dispute world for the pq-20261210-005-008 scenario.
 *
 * NorthStudio and the handover number Shared01 appear on two sealed originals
 * saved by different stations (MainStation / SubVenue).  Both seals are valid
 * and both carry revision 1 of the Shared grant, but the allowed windows
 * differ: the main copy covers the Morning candidate, the venue copy covers
 * the Afternoon candidate.  CityUnit coincidentally uses the same handover
 * number under its own partner identity.  Ruling notices are sealed deliveries
 * tucked between unrelated volumes.
 */

export const ISSUER = "NorthStudio";
export const HANDOVER = "Shared01";
export const AUTHORITY = "Arbiter";
export const RULE_KEY = "RuleShared";
export const MAIN_SHA = "main";
export const VENUE_SHA = "venue";

export const MAIN_WINDOW = { begin: 100, end: 145 };
export const VENUE_WINDOW = { begin: 145, end: 205 };

export const MAIN_MARKER = "MainStationSealWindow";
export const VENUE_MARKER = "SubVenueOtherWindow";
export const RULING_MARKER = "ArbitrationConfirmsMain";
export const RULING_LINE_REASON = `${RULING_MARKER}\r\n跨行列裁定理由：以实收封册指纹为准`;

export type Variant = "day" | "ruled-main" | "ruled-venue" | "contradiction" | "revoked" | "broken";

export interface World {
  directory: string;
  variant: Variant;
  paths: {
    policy: string;
    programme: string;
    manifest: string;
    main: string;
    venue: string;
    city: string;
    rulings?: string;
  };
  inputs: { policy: string; programme: string; manifest: string; width: number };
  shas: { main: string; venue: string };
  bytes: { main: Buffer; venue: Buffer; city: Buffer; rulings?: Buffer };
  close: () => Promise<void>;
}

function disputeProgramme() {
  return {
    requests: [
      request("DisputeShow", {
        received: 74, priority: 3, seats: 15, earliest: 80, latest: 200,
        choices: [choice("Morning", 110, "Gallery"), choice("Afternoon", 150, "Gallery")],
      }),
    ],
    bookings: [],
  };
}

function mainDelivery(): Buffer {
  return pack({ partner: ISSUER, id: HANDOVER, received: 40 }, [
    grant("Shared", 1, {
      ...MAIN_WINDOW, seats: 40, count: 2,
      note: `${MAIN_MARKER} 总台同步原件`,
    }),
  ], "\n");
}

function venueDelivery(): Buffer {
  return pack({ partner: ISSUER, id: HANDOVER, received: 42 }, [
    grant("Shared", 1, {
      ...VENUE_WINDOW, seats: 40, count: 2,
      note: `${VENUE_MARKER} 分会场另存收件`,
    }),
  ], "\n");
}

/** CityUnit uses the same handover number but a different issuing identity. */
function cityDelivery(): Buffer {
  return pack({ partner: "CityUnit", id: HANDOVER, received: 45 }, [
    grant("CityFull", 1, { begin: 100, end: 190, seats: 40, count: 3, note: "City co-holder" }),
  ], "\n");
}

function chalkBefore(): Buffer {
  return pack({ partner: "GuestArchive", id: "ChalkBefore", received: 36 }, [
    grant("ChalkGrant", 1, { film: "Chalk", edition: "Full", begin: 100, end: 190, note: "unrelated before" }),
  ], "\n");
}

function cityAfter(): Buffer {
  return pack({ partner: "CityUnit", id: "CityAfter", received: 52 }, [
    grant("CityAfter", 1, { begin: 120, end: 180, seats: 40, count: 3, note: "unrelated after" }),
  ], "\n");
}

function confirmRuling(noticeId: string, received: number, targetSha: string, key = RULE_KEY, version = 1): Buffer {
  return pack({ partner: AUTHORITY, id: noticeId, received }, [
    // RULING, material id, revision, target issuer, target handover, exact seal
    // fingerprint, verdict, cross-line reason (split-safe quoted CRLF).
    ["RULING", key, String(version), ISSUER, HANDOVER, targetSha, "confirm", RULING_LINE_REASON],
  ], "\n");
}

function revokeRuling(noticeId: string, received: number, key = RULE_KEY, version = 2): Buffer {
  return pack({ partner: AUTHORITY, id: noticeId, received }, [
    ["CANCEL", key, String(version), "ruling", "撤销先前确认，争议恢复"],
  ], "\n");
}

function rulingsBytes(variant: Variant, mainSha: string, venueSha: string): Buffer | undefined {
  switch (variant) {
    case "day":
      return undefined;
    case "ruled-main":
      return Buffer.concat([chalkBefore(), confirmRuling("RuleNoticeMain", 120, mainSha), cityAfter()]);
    case "ruled-venue":
      return Buffer.concat([chalkBefore(), confirmRuling("RuleNoticeVenue", 120, venueSha), cityAfter()]);
    case "contradiction": {
      const a = confirmRuling("RuleNoticeA", 130, mainSha, "RuleA", 1);
      const b = confirmRuling("RuleNoticeB", 130, venueSha, "RuleB", 1);
      return Buffer.concat([chalkBefore(), a, b, cityAfter()]);
    }
    case "revoked":
      return Buffer.concat([
        chalkBefore(),
        confirmRuling("RuleNoticeMain", 120, mainSha),
        revokeRuling("RuleCancelMain", 150),
        cityAfter(),
      ]);
    case "broken": {
      const ruling = confirmRuling("RuleNoticeBroken", 120, mainSha);
      const cut = ruling.indexOf("CLOSE");
      if (cut < 0) throw new Error("fixture ruling lacks CLOSE");
      const truncated = ruling.subarray(0, cut);
      return Buffer.concat([chalkBefore(), truncated, cityAfter()]);
    }
  }
}

export async function makeWorld(variant: Variant, width = 8192): Promise<World> {
  const directory = await mkdtemp(join(tmpdir(), "dispute-desk-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) =>
    writeFile(local(name), JSON.stringify(value) + "\n");

  const main = mainDelivery();
  const venue = venueDelivery();
  const city = cityDelivery();
  const mainSha = readChunks("MainStation", [main]).deliveries[0].sha;
  const venueSha = readChunks("SubVenue", [venue]).deliveries[0].sha;
  const rulings = rulingsBytes(variant, mainSha, venueSha);

  await json("policy.json", policy);
  await json("programme.json", disputeProgramme());

  const sources: Record<string, unknown>[] = [
    { label: "MainStation", file: "main.csv", handover: "main.handover.json" },
    { label: "SubVenue", file: "venue.csv", handover: "venue.handover.json" },
    { label: "CityDesk", file: "city.csv", handover: "city.handover.json" },
  ];
  await writeFile(local("main.csv"), main);
  await writeFile(local("venue.csv"), venue);
  await writeFile(local("city.csv"), city);

  const mainSource = readChunks("MainStation", [main]);
  const venueSource = readChunks("SubVenue", [venue]);
  const citySource = readChunks("CityDesk", [city]);
  // An independent handover sheet is issued at the latest receipt in its file,
  // so it is attached at the period cutoffs used by the scenario.
  const issuedAt = (source: ReturnType<typeof readChunks>) =>
    Math.max(0, ...source.deliveries.map(delivery => delivery.header?.received ?? 0));
  await json("main.handover.json", { schema: "screening-handover/1", ...handoverFor(mainSource, issuedAt(mainSource)) });
  await json("venue.handover.json", { schema: "screening-handover/1", ...handoverFor(venueSource, issuedAt(venueSource)) });
  await json("city.handover.json", { schema: "screening-handover/1", ...handoverFor(citySource, issuedAt(citySource)) });

  if (rulings) {
    await writeFile(local("rulings.csv"), rulings);
    // The broken world contains an incomplete seal, so it has no handover sheet.
    if (variant !== "broken") {
      const rulingSource = readChunks("Rulings", [rulings]);
      await json("rulings.handover.json", {
        schema: "screening-handover/1", ...handoverFor(rulingSource, issuedAt(rulingSource)),
      });
      sources.push({ label: "Rulings", file: "rulings.csv", handover: "rulings.handover.json" });
    } else {
      sources.push({ label: "Rulings", file: "rulings.csv" });
    }
  }

  await json("manifest.json", { sources });

  return {
    directory,
    variant,
    paths: {
      policy: local("policy.json"),
      programme: local("programme.json"),
      manifest: local("manifest.json"),
      main: local("main.csv"),
      venue: local("venue.csv"),
      city: local("city.csv"),
      ...(rulings ? { rulings: local("rulings.csv") } : {}),
    },
    inputs: {
      policy: local("policy.json"), programme: local("programme.json"),
      manifest: local("manifest.json"), width,
    },
    shas: { main: mainSha, venue: venueSha },
    bytes: { main, venue, city, ...(rulings ? { rulings } : {}) },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

/** Write a frozen day-one directory containing only the dispute originals. */
export async function makeDayWorld(width = 1): Promise<World> {
  return makeWorld("day", width);
}
