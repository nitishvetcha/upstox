import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { _resetPoolForTesting, _setPoolForTesting } from "./supabasePersistence.ts";
import {
  _resetPaperPersistenceForTesting,
  checkpointPaperValidationState,
  paperPersistenceBlockedReason,
  restorePaperValidationState,
} from "./paperValidationPersistence.ts";

// Keep the ledger and the opportunity store out of the repository's data directories.
process.env.DATABASE_URL = "postgres://paper-test.invalid/validation";
process.env.PAPER_TRADES_DIR = mkdtempSync(path.join(tmpdir(), "paper-trades-"));
process.env.PAPER_OPPORTUNITY_DIR = mkdtempSync(path.join(tmpdir(), "paper-opps-"));

type StateRow = { updated_at: Date; updated_at_raw: string; trades: unknown; events: unknown; opportunities: unknown };

// A fake client that answers only the statements the persistence layer sends. Every write is recorded with its params.
function fakeDb(options: { select: "fail" | StateRow | null; update?: "conflict" }) {
  const writes: { sql: string; params: unknown[] }[] = [];
  return {
    writes,
    async query(text: string, params: unknown[] = []) {
      if (/CREATE TABLE/.test(text)) return { rows: [] };
      if (/SELECT updated_at/.test(text)) {
        if (options.select === "fail") throw new Error("connection reset by peer");
        return { rows: options.select ? [options.select] : [] };
      }
      if (/INSERT INTO paper_validation_state|UPDATE paper_validation_state/.test(text)) {
        writes.push({ sql: text, params });
        return { rows: options.update === "conflict" ? [] : [{ updated_at_raw: "2026-12-03 10:00:00.000001+00" }] };
      }
      return { rows: [] };
    },
  };
}

function resetPersistence() {
  _resetPoolForTesting();
  _resetPaperPersistenceForTesting();
}

const cloudRow = (trades: unknown[], updatedAtRaw = "2026-12-03 10:00:00+00"): StateRow => ({
  updated_at: new Date("2026-12-03T10:00:00Z"),
  updated_at_raw: updatedAtRaw,
  trades,
  events: [],
  opportunities: [],
});

test("a failed restore blocks the checkpoint, so nothing reaches the cloud", async () => {
  resetPersistence();
  const client = fakeDb({ select: "fail" });
  _setPoolForTesting(client);

  const restored = await restorePaperValidationState();
  assert.equal(restored.status, "FAILED");
  assert.notEqual(paperPersistenceBlockedReason(), null);
  assert.equal(await checkpointPaperValidationState(), false);
  assert.equal(await checkpointPaperValidationState({ forceReset: true }), false);
  assert.equal(client.writes.length, 0);
});

test("a checkpoint that would lower the stored trade count is refused unless forceReset is set", async () => {
  resetPersistence();
  const client = fakeDb({ select: cloudRow([{ id: "cloud-trade" }]) });
  _setPoolForTesting(client);

  assert.equal((await restorePaperValidationState()).status, "RESTORED");
  // The local ledger is empty and the cloud holds one trade: a plain checkpoint would erase it.
  assert.equal(await checkpointPaperValidationState(), false);
  assert.equal(client.writes.length, 0);

  await checkpointPaperValidationState({ forceReset: true });
  assert.equal(client.writes.length, 1);
  // The write is a compare-and-swap against the version that was restored.
  assert.equal(client.writes[0]!.params.at(-1), "2026-12-03 10:00:00+00");
});

test("a write that loses the compare-and-swap blocks further writes until a later restore", async () => {
  resetPersistence();
  const client = fakeDb({ select: cloudRow([]), update: "conflict" });
  _setPoolForTesting(client);

  assert.equal((await restorePaperValidationState()).status, "RESTORED");
  assert.equal(await checkpointPaperValidationState(), false);
  assert.notEqual(paperPersistenceBlockedReason(), null);
});
