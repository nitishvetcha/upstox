import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadPicks, type SavedPick } from "../savedPicks.ts";
import {
  checkpointSavedPicks,
  mergePicksById,
  resetSavedPicksHydration,
  restoreSavedPicksIfMissing,
  type RemoteIo,
} from "./savedPicksPersistence.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-picks-cold-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const pick = (id: string, instrument: string): SavedPick =>
  ({ id, instrument, instrumentType: "STOCK", direction: "LONG", entry: 100, stopLoss: 95, targets: [110], source: "LIVE", savedAt: "2026-11-30T10:00:00.000Z", validation: "NOT_VALIDATED" }) as never;

// In-memory stand-in for Supabase saved_picks_state.
function remoteIo(initial: unknown[] | null) {
  const state = { rows: initial as unknown[] | null, saves: 0 };
  const io: RemoteIo = {
    enabled: () => true,
    load: async () => (state.rows === null ? null : [...state.rows]),
    save: async (picks) => {
      state.saves++;
      state.rows = [...picks];
      return true;
    },
  };
  return { io, state };
}

describe("saved picks cold start", () => {
  beforeEach(() => resetSavedPicksHydration());

  it("keeps the remote picks when the first write after a redeploy is a single new pick", async () => {
    const file = path.join(dir, "cold-1", "picks.json");
    const { io, state } = remoteIo([pick("c1", "COFORGE"), pick("p1", "PRESTIGE")]);

    // Cron order from the bug: the EOD scan writes its new pick to an empty disk first.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([pick("a1", "ANGELONE")]));

    await restoreSavedPicksIfMissing(file, io);
    const local = loadPicks(file).map((p) => p.instrument).sort();
    assert.deepEqual(local, ["ANGELONE", "COFORGE", "PRESTIGE"]);

    assert.equal(await checkpointSavedPicks(loadPicks(file), [], io), true);
    assert.deepEqual(state.rows!.map((p) => (p as SavedPick).instrument).sort(), ["ANGELONE", "COFORGE", "PRESTIGE"]);
  });

  it("never overwrites Supabase with an empty or unhydrated local array", async () => {
    const { io, state } = remoteIo([pick("c1", "COFORGE")]);
    assert.equal(await checkpointSavedPicks([], [], io), true);
    assert.deepEqual(state.rows!.map((p) => (p as SavedPick).id), ["c1"]);
  });

  it("does not write at all when Supabase cannot be read", async () => {
    const { io, state } = remoteIo(null);
    assert.equal(await checkpointSavedPicks([pick("a1", "ANGELONE")], [], io), false);
    assert.equal(state.saves, 0);
  });

  it("removes a pick from Supabase only when it is explicitly deleted", async () => {
    const { io, state } = remoteIo([pick("c1", "COFORGE"), pick("p1", "PRESTIGE")]);
    await checkpointSavedPicks([], ["c1"], io);
    assert.deepEqual(state.rows!.map((p) => (p as SavedPick).id), ["p1"]);
  });

  it("restores into a missing local file once, and retries after a failed load", async () => {
    const file = path.join(dir, "cold-2", "picks.json");
    const down = remoteIo(null);
    assert.equal(await restoreSavedPicksIfMissing(file, down.io), false);

    const up = remoteIo([pick("c1", "COFORGE")]);
    assert.equal(await restoreSavedPicksIfMissing(file, up.io), true);
    assert.deepEqual(loadPicks(file).map((p) => p.id), ["c1"]);
  });

  it("merges by id with the local copy winning a conflict", () => {
    const local = [{ ...pick("c1", "COFORGE"), notes: "local" } as never];
    const merged = mergePicksById(local, [pick("c1", "COFORGE"), pick("p1", "PRESTIGE")]);
    assert.equal(merged.length, 2);
    assert.equal((merged.find((p) => p.id === "c1") as never as { notes: string }).notes, "local");
  });
});
