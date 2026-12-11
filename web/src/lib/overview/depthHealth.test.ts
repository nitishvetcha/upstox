import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOT_FILE_STALE_MS,
  DEPTH_STALE_MS,
  botDepthFrom,
  computeNextDepth,
  indicatorTone,
  unknownDepthHealth,
  type BotFileRead,
} from "./depthHealthCore.ts";
import { BOT_DEPTH_DURABLE_NAME, loadDepthHealth } from "./depthHealth.ts";
import { _resetPoolForTesting, _setPoolForTesting } from "../services/supabasePersistence.ts";

const NOW = 1_800_000_000_000;

const botData = (over: Record<string, unknown> = {}): BotFileRead => ({
  kind: "data",
  raw: { writtenAt: NOW - 3_000, quoteCount: 180, latestFeedTs: NOW - 2_000, source: "websocket", ...over },
});

describe("computeNextDepth (mock quote state)", () => {
  it("empty store: source none, nulls for feed fields", () => {
    assert.deepEqual(computeNextDepth([], NOW), { quoteCount: 0, latestFeedTs: null, deltaMs: null, staleCount: 0, source: "none" });
  });

  it("LTP-only quotes are counted but are not websocket depth", () => {
    const h = computeNextDepth([{ depthFeedTs: null }, { depthFeedTs: null }], NOW);
    assert.equal(h.quoteCount, 2);
    assert.equal(h.source, "none");
    assert.equal(h.deltaMs, null);
  });

  it("latest feed ts is the maximum stamp, and stale counts only stamps older than 30 s", () => {
    const h = computeNextDepth(
      [{ depthFeedTs: NOW - 2_000 }, { depthFeedTs: NOW - 800 }, { depthFeedTs: NOW - DEPTH_STALE_MS - 1 }, { depthFeedTs: null }],
      NOW,
    );
    assert.equal(h.latestFeedTs, NOW - 800);
    assert.equal(h.deltaMs, 800);
    assert.equal(h.staleCount, 1);
    assert.equal(h.source, "websocket");
  });

  it("ignores non-finite stamps", () => {
    const h = computeNextDepth([{ depthFeedTs: Number.NaN }, { depthFeedTs: Infinity }, { depthFeedTs: NOW - 500 }], NOW);
    assert.equal(h.latestFeedTs, NOW - 500);
  });
});

describe("botDepthFrom (file states)", () => {
  it("missing file: source missing, nulls", () => {
    const b = botDepthFrom({ kind: "missing" }, NOW);
    assert.equal(b.source, "missing");
    assert.equal(b.writtenAt, null);
    assert.equal(b.deltaMs, null);
  });

  it("unreadable file: source unknown", () => {
    assert.equal(botDepthFrom({ kind: "unreadable" }, NOW).source, "unknown");
  });

  it("fresh websocket file: source websocket, deltaMs from the feed frame, ageMs from the write", () => {
    const b = botDepthFrom(botData(), NOW);
    assert.equal(b.source, "websocket");
    assert.equal(b.deltaMs, 2_000);
    assert.equal(b.ageMs, 3_000);
    assert.equal(b.quoteCount, 180);
  });

  it("fresh none file: source none", () => {
    assert.equal(botDepthFrom(botData({ source: "none", latestFeedTs: null }), NOW).source, "none");
  });

  it("file older than 60 s is stale, never websocket", () => {
    assert.equal(botDepthFrom(botData({ writtenAt: NOW - BOT_FILE_STALE_MS - 1 }), NOW).source, "stale");
  });

  it("exactly 60 s old is not stale", () => {
    assert.equal(botDepthFrom(botData({ writtenAt: NOW - BOT_FILE_STALE_MS }), NOW).source, "websocket");
  });

  it("written in the future: unknown (cannot vouch for the clock)", () => {
    assert.equal(botDepthFrom(botData({ writtenAt: NOW + 5_000 }), NOW).source, "unknown");
  });

  it("malformed shapes fail closed to unknown", () => {
    const bad: Array<Record<string, unknown>> = [
      { writtenAt: "yesterday", quoteCount: 1, latestFeedTs: null, source: "websocket" },
      { writtenAt: NOW, quoteCount: -1, latestFeedTs: null, source: "websocket" },
      { writtenAt: NOW, quoteCount: 1, latestFeedTs: "x", source: "websocket" },
      { writtenAt: NOW, quoteCount: 1, latestFeedTs: null, source: "maybe" },
    ];
    for (const raw of bad) assert.equal(botDepthFrom({ kind: "data", raw }, NOW).source, "unknown", JSON.stringify(raw));
    assert.equal(botDepthFrom({ kind: "data", raw: null }, NOW).source, "unknown");
  });
});

describe("indicatorTone", () => {
  it("green below 5000 ms, amber to 30000 exclusive, red from 30000", () => {
    assert.equal(indicatorTone("websocket", 4_999), "green");
    assert.equal(indicatorTone("websocket", 5_000), "amber");
    assert.equal(indicatorTone("websocket", 29_999), "amber");
    assert.equal(indicatorTone("websocket", 30_000), "red");
  });

  it("grey only for missing", () => {
    assert.equal(indicatorTone("missing", null), "grey");
  });

  it("red for none, stale, unknown, and a missing delta", () => {
    assert.equal(indicatorTone("none", null), "red");
    assert.equal(indicatorTone("stale", 1_000), "red");
    assert.equal(indicatorTone("unknown", null), "red");
    assert.equal(indicatorTone("websocket", null), "red");
  });
});

describe("loadDepthHealth (mock store and mock files)", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "depth-health-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const reader = (quotes: Array<{ depthFeedTs: number | null }>) => ({ getAllQuotes: () => quotes });
  const write = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  };

  it("API payload carries both blocks, with bot missing when no file exists", async () => {
    const h = await loadDepthHealth(NOW, reader([{ depthFeedTs: NOW - 900 }]), join(dir, "absent.json"));
    assert.equal(h.serverClockMs, NOW);
    assert.equal(h.next.source, "websocket");
    assert.equal(h.next.deltaMs, 900);
    assert.equal(h.bot.source, "missing");
    assert.equal(h.bot.quoteCount, null);
  });

  it("reads a fresh bot file alongside the store", async () => {
    const file = write("fresh.json", JSON.stringify({ writtenAt: NOW - 1_000, quoteCount: 42, latestFeedTs: NOW - 700, source: "websocket" }));
    const h = await loadDepthHealth(NOW, reader([]), file);
    assert.equal(h.next.source, "none");
    assert.equal(h.bot.source, "websocket");
    assert.equal(h.bot.deltaMs, 700);
  });

  it("a malformed bot file is unknown, not a crash", async () => {
    const file = write("broken.json", "{not json");
    assert.equal((await loadDepthHealth(NOW, reader([]), file)).bot.source, "unknown");
  });

  it("a throwing quote store is unknown for next and leaves bot intact", async () => {
    const file = write("ok.json", JSON.stringify({ writtenAt: NOW, quoteCount: 1, latestFeedTs: NOW, source: "websocket" }));
    const h = await loadDepthHealth(
      NOW,
      { getAllQuotes: () => { throw new Error("store offline"); } },
      file,
    );
    assert.equal(h.next.source, "unknown");
    assert.equal(h.next.quoteCount, null);
    assert.equal(h.bot.source, "websocket");
  });

  it("unknownDepthHealth is all-null with unknown sources", () => {
    const u = unknownDepthHealth(NOW);
    assert.equal(u.next.source, "unknown");
    assert.equal(u.bot.source, "unknown");
    assert.equal(u.serverClockMs, NOW);
  });
});

describe("loadDepthHealth with DATABASE_URL (fake client)", () => {
  let dir: string;
  const prevUrl = process.env.DATABASE_URL;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "depth-health-db-"));
    process.env.DATABASE_URL = "postgres://depth-test.invalid/db";
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prevUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevUrl;
    _resetPoolForTesting();
  });
  const reader = { getAllQuotes: () => [] };
  // payload: the stored bot record; undefined = no row; fail = the query throws.
  const fakeDb = (payload: unknown, fail = false) => ({
    query: async (sql: string) => {
      if (sql.includes(BOT_DEPTH_DURABLE_NAME) || sql.includes("durable_state")) {
        if (fail) throw new Error("db down");
        return { rows: payload === undefined ? [] : [{ payload }] };
      }
      return { rows: [] }; // schema setup
    },
  });

  it("the stored record wins over a missing local file", async () => {
    _setPoolForTesting(fakeDb({ writtenAt: NOW - 1_000, quoteCount: 9, latestFeedTs: NOW - 500, source: "websocket" }));
    const h = await loadDepthHealth(NOW, reader, join(dir, "absent.json"));
    assert.equal(h.bot.source, "websocket");
    assert.equal(h.bot.quoteCount, 9);
  });

  it("a database error falls back to the local file", async () => {
    _setPoolForTesting(fakeDb(null, true));
    const file = join(dir, "fallback.json");
    writeFileSync(file, JSON.stringify({ writtenAt: NOW - 1_000, quoteCount: 42, latestFeedTs: NOW - 700, source: "websocket" }));
    const h = await loadDepthHealth(NOW, reader, file);
    assert.equal(h.bot.quoteCount, 42);
  });

  it("no stored row falls back to the local file", async () => {
    _setPoolForTesting(fakeDb(undefined));
    const h = await loadDepthHealth(NOW, reader, join(dir, "absent.json"));
    assert.equal(h.bot.source, "missing");
  });
});
