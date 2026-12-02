import { describe, it, beforeEach, afterEach, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { durableIo, type DurableIo } from "./durableState.ts";
import { checkpointSettlementEvidence, restoreSettlementEvidence } from "./paperValidationPersistence.ts";
import { hydrateTrackedPicks, TRACKED_PICKS_DURABLE } from "./trackedPicksStore.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "durable-evidence-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function io(rows: Record<string, unknown> | "unreadable"): { io: DurableIo; rows: Record<string, unknown> | null } {
  const state = { rows: rows === "unreadable" ? null : { ...rows } };
  const api: DurableIo = {
    enabled: () => true,
    load: async (n) => (state.rows === null ? { ok: false } : { ok: true, value: state.rows[n] ?? null }),
    save: async (n, v) => { if (state.rows) state.rows[n] = v; return true; },
  };
  return { io: api, rows: state.rows };
}

describe("settlement evidence: cold-start restore and checkpoint", () => {
  it("restores missing settlement files and never overwrites a local record", async () => {
    const dir = path.join(root, "restore");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settlement_2026-11-30.json"), "LOCAL");
    const remote = io({ settlement_evidence: { files: { "settlement_2026-11-30.json": "REMOTE", "meta_2026-11-30.json": "{}", "quarantine_log.jsonl": "{}\n" } } });
    const written = await restoreSettlementEvidence(dir, remote.io);
    assert.equal(written, 2);
    assert.equal(fs.readFileSync(path.join(dir, "settlement_2026-11-30.json"), "utf8"), "LOCAL", "local record kept");
    assert.equal(fs.readFileSync(path.join(dir, "meta_2026-11-30.json"), "utf8"), "{}");
  });

  it("refuses unsafe file names from the durable copy", async () => {
    const dir = path.join(root, "unsafe");
    const remote = io({ settlement_evidence: { files: { "../escape.json": "x" } } });
    assert.equal(await restoreSettlementEvidence(dir, remote.io), 0);
    assert.equal(fs.existsSync(path.join(root, "escape.json")), false);
  });

  it("checkpoints the union of remote and local text evidence", async () => {
    const dir = path.join(root, "checkpoint");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settlement_2026-12-01.json"), "{\"new\":true}");
    const remote = io({ settlement_evidence: { files: { "settlement_2026-11-30.json": "{\"old\":true}" } } });
    assert.equal(await checkpointSettlementEvidence(dir, remote.io), true);
    const files = (remote.rows!.settlement_evidence as { files: Record<string, string> }).files;
    assert.deepEqual(Object.keys(files).sort(), ["settlement_2026-11-30.json", "settlement_2026-12-01.json"]);
  });

  it("writes nothing when the durable copy cannot be read", async () => {
    const dir = path.join(root, "down");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settlement_2026-12-01.json"), "{}");
    const down = io("unreadable");
    assert.equal(await checkpointSettlementEvidence(dir, down.io), false);
    assert.equal(down.rows, null);
  });
});

describe("tracked picks: boot-time hydration", () => {
  let saved: { enabled: typeof durableIo.enabled; load: typeof durableIo.load; save: typeof durableIo.save };
  let prevDir: string | undefined;
  beforeEach(() => {
    saved = { enabled: durableIo.enabled, load: durableIo.load, save: durableIo.save };
    prevDir = process.env.TRACKED_PICKS_DIR;
  });
  afterEach(() => {
    Object.assign(durableIo, saved);
    if (prevDir === undefined) delete process.env.TRACKED_PICKS_DIR; else process.env.TRACKED_PICKS_DIR = prevDir;
  });

  it("adds a durable pick the local file is missing and keeps local-only picks", async () => {
    const dir = path.join(root, "tracked-cold");
    fs.mkdirSync(dir, { recursive: true });
    process.env.TRACKED_PICKS_DIR = dir;
    fs.writeFileSync(path.join(dir, "tracked-picks.json"), JSON.stringify([{ id: "local-1", underlying: "NIFTY" }]));
    const remote = io({ [TRACKED_PICKS_DURABLE]: [{ id: "remote-1", underlying: "BANKNIFTY" }] });
    Object.assign(durableIo, remote.io);
    assert.equal(await hydrateTrackedPicks(), 1);
    const ids = (JSON.parse(fs.readFileSync(path.join(dir, "tracked-picks.json"), "utf8")) as { id: string }[]).map((p) => p.id).sort();
    assert.deepEqual(ids, ["local-1", "remote-1"]);
  });

  it("does nothing when the durable store cannot be read, so local picks are never replaced", async () => {
    const dir = path.join(root, "tracked-down");
    fs.mkdirSync(dir, { recursive: true });
    process.env.TRACKED_PICKS_DIR = dir;
    fs.writeFileSync(path.join(dir, "tracked-picks.json"), JSON.stringify([{ id: "local-1" }]));
    Object.assign(durableIo, io("unreadable").io);
    assert.equal(await hydrateTrackedPicks(), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "tracked-picks.json"), "utf8")), [{ id: "local-1" }]);
  });
});
