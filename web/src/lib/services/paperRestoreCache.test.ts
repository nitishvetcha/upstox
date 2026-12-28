import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { _resetPoolForTesting, _setPoolForTesting } from "./supabasePersistence.ts";
import { CHECKPOINT_MIN_INTERVAL_MS,
  _resetPaperPersistenceForTesting,
  checkpointValidationState,
  paperPersistenceBlockedReason,
  RESTORE_VERSION_CHECK_MS,
  restorePaperValidationState,
} from "./paperValidationPersistence.ts";
import { savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";
import { getPaperTradingEngine } from "./paperStore.ts";

// Keep the ledger and the opportunity store out of the repository's data directories.
process.env.DATABASE_URL = "postgres://paper-test.invalid/validation";
process.env.PAPER_TRADES_DIR = mkdtempSync(path.join(tmpdir(), "paper-trades-"));
process.env.PAPER_OPPORTUNITY_DIR = mkdtempSync(path.join(tmpdir(), "paper-opps-"));

type StateRow = { updated_at: Date; updated_at_raw: string; trades: unknown; events: unknown; opportunities: unknown };

// Records every statement, so a test can count full-row reads, version reads and writes separately.
function fakeDb(options: { select: "fail" | StateRow | null }) {
  const writes: { params: unknown[] }[] = [];
  const queries: string[] = [];
  return {
    writes,
    queries,
    async query(text: string, params: unknown[] = []) {
      queries.push(text);
      if (/CREATE TABLE/.test(text)) return { rows: [] };
      if (/SELECT updated_at/.test(text)) {
        if (options.select === "fail") throw new Error("connection reset by peer");
        return { rows: options.select ? [options.select] : [] };
      }
      if (/INSERT INTO paper_validation_state|UPDATE paper_validation_state/.test(text)) {
        writes.push({ params });
        return { rows: [{ updated_at_raw: "2026-12-04 10:00:00.000001+00" }] };
      }
      return { rows: [] };
    },
  };
}

const fullRowReads = (client: ReturnType<typeof fakeDb>) =>
  client.queries.filter((q) => /trades, events, opportunities\s+FROM paper_validation_state/.test(q)).length;
const versionReads = (client: ReturnType<typeof fakeDb>) =>
  client.queries.filter((q) => /SELECT updated_at::text AS updated_at_raw FROM paper_validation_state/.test(q)).length;

const cloudRow = (opportunities: unknown[] = [], updatedAtRaw = "2026-12-03 10:00:00+00", updatedAt = "2026-12-03T10:00:00Z"): StateRow => ({
  updated_at: new Date(updatedAt),
  updated_at_raw: updatedAtRaw,
  trades: [],
  events: [],
  opportunities,
});

function resetPersistence() {
  _resetPoolForTesting();
  _resetPaperPersistenceForTesting();
}

test("a restored process reads the version token, and the full row only when that version changed", async () => {
  resetPersistence();
  const state: { select: "fail" | StateRow | null } = { select: cloudRow() };
  const client = fakeDb(state);
  _setPoolForTesting(client);
  const t0 = Date.parse("2026-12-03T10:00:00.000Z");

  const first = await restorePaperValidationState(t0);
  assert.equal(first.status, "RESTORED");
  assert.equal(first.restoredFromCache, false);
  assert.equal(fullRowReads(client), 1);

  // Within the check interval the restored process reads nothing at all.
  const before = client.queries.length;
  const cached = await restorePaperValidationState(t0 + 60_000);
  assert.equal(cached.restoredFromCache, true);
  assert.equal(client.queries.length, before);

  // At the interval only the version token is read. The row is not, because the version did not change.
  const atInterval = await restorePaperValidationState(t0 + RESTORE_VERSION_CHECK_MS);
  assert.equal(atInterval.restoredFromCache, true);
  assert.equal(versionReads(client), 1);
  assert.equal(fullRowReads(client), 1);

  // Another writer changed the row: the next check sees a new version and reads the full row.
  state.select = cloudRow([], "2026-12-03 10:04:00+00", "2026-12-03T10:04:00Z");
  const changed = await restorePaperValidationState(t0 + 2 * RESTORE_VERSION_CHECK_MS);
  assert.equal(changed.restoredFromCache, false);
  assert.equal(fullRowReads(client), 2);
});

test("an unreadable version check falls through to the full restore, which reports the failure", async () => {
  resetPersistence();
  const state: { select: "fail" | StateRow | null } = { select: cloudRow() };
  _setPoolForTesting(fakeDb(state));
  const t0 = Date.parse("2026-12-03T10:00:00.000Z");
  assert.equal((await restorePaperValidationState(t0)).status, "RESTORED");

  state.select = "fail";
  const later = await restorePaperValidationState(t0 + RESTORE_VERSION_CHECK_MS);
  assert.equal(later.status, "FAILED");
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

test("the first checkpoint after a restore does not rewrite a row whose only change is the 48h prune", async () => {
  resetPersistence();
  // The cloud holds one terminal opportunity that closed 72 hours before the restore, so the 48h prune drops it.
  const aged = makeOpp({ id: "opp-aged-out" });
  const client = fakeDb({ select: cloudRow([aged], "2026-12-04 10:00:00+00", "2026-12-04T10:00:00Z") });
  _setPoolForTesting(client);
  const restoreAt = Date.parse("2026-12-04T10:00:00.000Z");

  assert.equal((await restorePaperValidationState(restoreAt)).status, "RESTORED");
  const result = await checkpointValidationState({}, restoreAt);
  assert.equal(result.ok, true);
  assert.equal(result.skippedUnchanged, true);
  assert.equal(client.writes.length, 0);
});

test("settlement evidence is checkpointed on the first state change, then only when its files change", async () => {
  resetPersistence();
  const client = fakeDb({ select: cloudRow() });
  _setPoolForTesting(client);
  const t0 = Date.parse("2026-12-03T10:00:00.000Z");
  assert.equal((await restorePaperValidationState(t0)).status, "RESTORED");
  const durableQueries = () => client.queries.filter((q) => /durable_state/.test(q)).length;

  // First state change in this process: the settlement blob is read and written once.
  savePaperOpportunity(makeOpp({ id: "opp-settle-1", status: "OPEN", closedAt: null }));
  const first = await checkpointValidationState({}, t0 + CHECKPOINT_MIN_INTERVAL_MS);
  assert.equal(first.ok, true);
  assert.equal(client.writes.length, 1);
  const afterFirst = durableQueries();
  assert.ok(afterFirst > 0);

  // Another state change, with the settlement files unchanged: the row is written, the settlement blob is not touched.
  savePaperOpportunity(makeOpp({ id: "opp-settle-2", status: "OPEN", closedAt: null }));
  const second = await checkpointValidationState({}, t0 + 2 * CHECKPOINT_MIN_INTERVAL_MS);
  assert.equal(second.ok, true);
  assert.equal(client.writes.length, 2);
  assert.equal(durableQueries(), afterFirst);
});

test("a trade opening is uploaded at once, while price-only changes wait 15 minutes", async () => {
  resetPersistence();
  const client = fakeDb({ select: cloudRow() });
  _setPoolForTesting(client);
  const t0 = Date.parse("2026-12-03T10:00:00.000Z");
  assert.equal((await restorePaperValidationState(t0)).status, "RESTORED");
  savePaperOpportunity(makeOpp({ id: "opp-mark-1", status: "OPEN", closedAt: null }));
  const held = await checkpointValidationState({}, t0 + 60_000);
  assert.equal(held.deferred, true);
  assert.equal(client.writes.length, 0);
  const engine = getPaperTradingEngine();
  const prev = { trades: engine.getTrades(), events: engine.getEvents() };
  try {
    engine.setTrades([...prev.trades, { id: "pt_new", status: "OPEN" } as never], [...prev.events, { tradeId: "pt_new", event: "PAPER_TRADE_OPENED", timestamp: new Date(t0).toISOString() } as never]);
    const now = await checkpointValidationState({}, t0 + 120_000);
    assert.equal(now.deferred, undefined);
    assert.equal(client.writes.length, 1);
  } finally {
    engine.setTrades(prev.trades, prev.events);
  }
});
