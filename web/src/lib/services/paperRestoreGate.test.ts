import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { _resetPoolForTesting, _setPoolForTesting } from "./supabasePersistence.ts";
import {
  _resetPaperPersistenceForTesting,
  CHECKPOINT_HEARTBEAT_MS, CHECKPOINT_MIN_INTERVAL_MS,
  checkpointPaperValidationState,
  checkpointValidationState,
  paperPersistenceBlockedReason,
  pruneHotValidationOpportunities,
  restorePaperValidationState,
} from "./paperValidationPersistence.ts";
import { savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";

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

function makeOpp(overrides: Partial<PaperOpportunity>): PaperOpportunity {
  return {
    id: overrides.id ?? "opp-1",
    createdAt: "2026-12-01T09:30:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    closedAt: "2026-12-01T10:00:00.000Z",
    source: "LIVE",
    provenance: "LIVE_COLLECTOR",
    instrumentType: "OPTION",
    underlying: "NIFTY",
    symbol: null,
    instrumentKey: "NSE_FO|1",
    optionType: "CE",
    strike: 24000,
    expiry: "2026-12-03",
    strategyType: "Long Call",
    direction: "BULLISH",
    entry: 100,
    stop: 80,
    target1: 130,
    target2: 150,
    riskPerUnit: 20,
    rr1: 1.5,
    rr2: 2.5,
    spotAtEntry: 24000,
    iv: null,
    delta: null,
    oi: null,
    volume: null,
    spread: null,
    score: 70,
    confidence: 70,
    grade: "A",
    signalAgreement: 3,
    regime: "BULLISH",
    eventRisk: null,
    reasons: ["test"],
    reasonCodes: [],
    strategyVersion: "11.4",
    status: "EXPIRED",
    openedAt: "2026-12-01T09:30:00.000Z",
    openedPaperTradeId: null,
    exitPrice: null,
    exitReason: null,
    realizedPnl: null,
    realizedR: null,
    mfe: 0,
    mae: 0,
    mfeR: 0,
    maeR: 0,
    underlyingEntry: 24000,
    underlyingExit: null,
    underlyingMfe: 0,
    underlyingMae: 0,
    durationSeconds: 1800,
    events: [],
    ...overrides,
  } as PaperOpportunity;
}

test("dirty-state fingerprint skips unchanged checkpoints within 30m, writes a change within 15m, and writes 30m heartbeat", async () => {
  resetPersistence();
  const oppsDir = mkdtempSync(path.join(tmpdir(), "paper-opps-dirty-"));
  const prevOppDir = process.env.PAPER_OPPORTUNITY_DIR;
  process.env.PAPER_OPPORTUNITY_DIR = oppsDir;
  try {
    const baseMs = Date.parse("2026-12-04T10:00:00.000Z");
    const freshOpp = makeOpp({
      id: "opp-fresh",
      status: "OPEN",
      createdAt: new Date(baseMs - 10 * 60_000).toISOString(),
      updatedAt: new Date(baseMs - 10 * 60_000).toISOString(),
      closedAt: null,
    });
    const client = fakeDb({
      select: {
        updated_at: new Date(baseMs),
        updated_at_raw: "2026-12-04 10:00:00+00",
        trades: [],
        events: [],
        opportunities: [freshOpp],
      },
    });
    _setPoolForTesting(client);

    const origNow = Date.now;
    Date.now = () => baseMs + 60_000;
    try {
      const restored = await restorePaperValidationState();
      assert.equal(restored.status, "RESTORED");

      // 3 minutes later, unchanged -> SQL UPDATE skipped
      const skip1 = await checkpointValidationState({}, baseMs + 3 * 60_000);
      assert.equal(skip1.ok, true);
      assert.equal(skip1.skippedUnchanged, true);
      assert.equal(client.writes.length, 0);

      // Mutation occurs -> writes immediately
      savePaperOpportunity(makeOpp({
        id: "opp-new",
        status: "OPEN",
        createdAt: new Date(baseMs + 4 * 60_000).toISOString(),
        updatedAt: new Date(baseMs + 4 * 60_000).toISOString(),
        closedAt: null,
      }));
      // A new signal record with no trade change is held back until 15 minutes after the last write.
      const deferred = await checkpointValidationState({}, baseMs + 4 * 60_000);
      assert.equal(deferred.ok, true);
      assert.equal(deferred.deferred, true);
      assert.equal(client.writes.length, 0);
      const writeAt = baseMs + CHECKPOINT_MIN_INTERVAL_MS;
      const dirtyWrite = await checkpointValidationState({}, writeAt);
      assert.equal(dirtyWrite.ok, true);
      assert.equal(dirtyWrite.skippedUnchanged, false);
      assert.equal(client.writes.length, 1);

      // Unchanged 10 minutes after last write -> still skipped
      const skip2 = await checkpointValidationState({}, writeAt + 10 * 60_000);
      assert.equal(skip2.ok, true);
      assert.equal(skip2.skippedUnchanged, true);
      assert.equal(client.writes.length, 1);

      // >= 30 minutes elapsed -> heartbeat write runs
      const heartbeat = await checkpointValidationState({}, writeAt + CHECKPOINT_HEARTBEAT_MS);
      assert.equal(heartbeat.ok, true);
      assert.equal(heartbeat.skippedUnchanged, false);
      assert.equal(client.writes.length, 2);
    } finally {
      Date.now = origNow;
    }
  } finally {
    process.env.PAPER_OPPORTUNITY_DIR = prevOppDir;
    rmSync(oppsDir, { recursive: true, force: true });
  }
});

test("pruneHotValidationOpportunities drops >48h terminal unopened opportunities while keeping linked and recent records", () => {
  const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
  const oldIso = new Date(nowMs - 49 * 60 * 60 * 1000).toISOString();
  const recentIso = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();

  const pruned = pruneHotValidationOpportunities(
    [
      makeOpp({ id: "old-expired-unopened", status: "EXPIRED", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-unpriced-unopened", status: "EOD_UNPRICED", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-invalidated-unopened", status: "INVALIDATED", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-t1-unopened", status: "TARGET1_HIT", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-stop-unopened", status: "STOP_HIT", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-linked-keep", status: "STOP_HIT", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: "pt_1" }),
      makeOpp({ id: "old-priced-exit-keep", status: "TIME_EXIT_25M", closedAt: oldIso, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "old-open-keep", status: "OPEN", closedAt: null, updatedAt: oldIso, openedPaperTradeId: null }),
      makeOpp({ id: "recent-expired-keep", status: "EXPIRED", closedAt: recentIso, updatedAt: recentIso, openedPaperTradeId: null }),
    ],
    nowMs,
  );

  assert.deepEqual(
    pruned.map((o) => o.id),
    ["old-linked-keep", "old-priced-exit-keep", "old-open-keep", "recent-expired-keep"],
  );
});

// One opportunity directory per test, removed afterwards.
async function withOpportunityDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "paper-opps-gate-"));
  const prev = process.env.PAPER_OPPORTUNITY_DIR;
  process.env.PAPER_OPPORTUNITY_DIR = dir;
  try {
    await run(dir);
  } finally {
    process.env.PAPER_OPPORTUNITY_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Restores with Date.now pinned to the restore instant, the way a cycle sees it.
async function restoreAt(restoreMs: number): Promise<void> {
  const origNow = Date.now;
  Date.now = () => restoreMs;
  try {
    assert.equal((await restorePaperValidationState()).status, "RESTORED");
  } finally {
    Date.now = origNow;
  }
}

test("pruning aged-out terminal opportunities checkpoints without refusal, then stays unchanged", async () => {
  resetPersistence();
  await withOpportunityDir(async () => {
    const restoreMs = Date.parse("2026-12-04T10:00:00.000Z");
    const closedAt = new Date(restoreMs - 60 * 60_000).toISOString(); // closed an hour before the restore
    const fresh = new Date(restoreMs - 5 * 60_000).toISOString();
    const opportunities = [
      ...Array.from({ length: 19 }, (_, i) =>
        makeOpp({ id: `terminal-${i}`, status: "EXPIRED", closedAt, updatedAt: closedAt, openedPaperTradeId: null }),
      ),
      makeOpp({ id: "linked", status: "STOP_HIT", closedAt, updatedAt: closedAt, openedPaperTradeId: "pt_1" }),
      ...Array.from({ length: 3005 }, (_, i) =>
        makeOpp({ id: `open-${i}`, status: "OPEN", closedAt: null, createdAt: fresh, updatedAt: fresh }),
      ),
    ];
    const client = fakeDb({
      select: { updated_at: new Date(restoreMs), updated_at_raw: "2026-12-04 10:00:00+00", trades: [], events: [], opportunities },
    });
    _setPoolForTesting(client);
    await restoreAt(restoreMs);

    // 49 hours on, the 19 terminal rows are past 48h. They leave the write, and that is not a shrink.
    const later = restoreMs + 49 * 60 * 60_000;
    const pruned = await checkpointValidationState({}, later);
    assert.equal(pruned.ok, true);
    assert.equal(pruned.reason, undefined);
    assert.equal(pruned.prunedOpportunities, 19);
    assert.equal(client.writes.length, 1);
    const stored = JSON.parse(client.writes[0]!.params[3] as string) as PaperOpportunity[];
    assert.equal(stored.length, 3006);

    // Nothing changed since that write, so the next checkpoint is skipped inside the heartbeat interval.
    const again = await checkpointValidationState({}, later + 60_000);
    assert.equal(again.ok, true);
    assert.equal(again.skippedUnchanged, true);
    assert.equal(client.writes.length, 1);
  });
});

test("a checkpoint is refused, with no write, when a protected opportunity has vanished locally", async () => {
  resetPersistence();
  await withOpportunityDir(async (dir) => {
    const restoreMs = Date.parse("2026-12-04T10:00:00.000Z");
    const fresh = new Date(restoreMs - 10 * 60_000).toISOString();
    const client = fakeDb({
      select: {
        updated_at: new Date(restoreMs),
        updated_at_raw: "2026-12-04 10:00:00+00",
        trades: [],
        events: [],
        opportunities: [makeOpp({ id: "opp-open", status: "OPEN", closedAt: null, createdAt: fresh, updatedAt: fresh })],
      },
    });
    _setPoolForTesting(client);
    await restoreAt(restoreMs);

    rmSync(path.join(dir, "popp_opp-open.json"));
    const refused = await checkpointValidationState({}, restoreMs + 60_000);
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? "", /protected opportunities/);
    assert.equal(client.writes.length, 0);
  });
});

test("a restored state whose keys come back in another order is not rewritten while nothing changed", async () => {
  resetPersistence();
  await withOpportunityDir(async () => {
    const restoreMs = Date.parse("2026-12-04T10:00:00.000Z");
    const fresh = new Date(restoreMs - 10 * 60_000).toISOString();
    const local = makeOpp({ id: "opp-local", status: "OPEN", closedAt: null, createdAt: fresh, updatedAt: fresh });
    savePaperOpportunity(local);
    // JSONB returns each object's keys in its own order. The cloud copy of the same record is reversed here.
    const fromJsonb = Object.fromEntries(Object.entries(local).reverse()) as PaperOpportunity;
    const client = fakeDb({
      select: { updated_at: new Date(restoreMs), updated_at_raw: "2026-12-04 10:00:00+00", trades: [], events: [], opportunities: [fromJsonb] },
    });
    _setPoolForTesting(client);
    await restoreAt(restoreMs);

    const unchanged = await checkpointValidationState({}, restoreMs + 60_000);
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.skippedUnchanged, true);
    assert.equal(client.writes.length, 0);
  });
});
