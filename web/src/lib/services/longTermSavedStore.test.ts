import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { addHolding, listHoldings, removeHolding, resetLongTermSavedState, updateHolding, type HoldingsIo, type LongTermHolding, type NewHolding } from "./longTermSavedStore.ts";
import { recalcLongTermReview, longTermBufferPct } from "../levelRecalc.ts";

const NOW = new Date("2026-12-01T05:00:00Z");
const newHolding = (over: Partial<NewHolding> = {}): NewHolding => ({
  symbol: "TCS", isin: "INE000000001", entryPrice: 3500, quantity: 7,
  horizonCode: "CORE_LONG_TERM", horizonLabel: "12–36+ Months (Core Long-Term)", verdict: "CORE_ACCUMULATE", score: 82,
  buyZone: { low: 3300, high: 3450 }, reviewLevel: 3300, reviewLevelBasis: "200-day average (structural)",
  reviewBufferFraction: 0.06, reviewDate: "2027-03-01", entryDate: "2026-12-01", ...over,
});
const stored = (h: LongTermHolding) => JSON.parse(JSON.stringify(h)) as unknown;

// In-memory stand-in for the long_term_saved_state row.
function io(initial: unknown[] | null) {
  const row = { holdings: initial as unknown[] | null, saves: 0, failSave: false };
  const api: HoldingsIo = {
    enabled: () => true,
    load: async () => (row.holdings === null ? null : [...row.holdings]),
    save: async (h) => {
      row.saves++;
      if (row.failSave) return false;
      row.holdings = h.map(stored);
      return true;
    },
  };
  return { api, row };
}

describe("long-term saved holdings: cold start and persistence", () => {
  beforeEach(() => resetLongTermSavedState());

  it("fails closed on cold start: an unreadable store reports unavailable and refuses every write", async () => {
    const { api, row } = io(null);
    assert.equal((await listHoldings(api)).available, false);
    const add = await addHolding(api, newHolding(), NOW);
    assert.deepEqual(add, { ok: false, error: "UNAVAILABLE" });
    assert.equal(row.saves, 0, "nothing is written over an unreadable store");
  });

  it("hydrates the saved holdings before any write, and a new save keeps the stored ones", async () => {
    const existing = { id: "lt-old", savedAt: NOW.toISOString(), ...newHolding({ symbol: "INFY", reviewBufferFraction: 0.1, reviewLevel: 1200 }) } as LongTermHolding;
    const { api, row } = io([stored(existing)]);
    const got = await listHoldings(api);
    assert.equal(got.available, true);
    assert.equal(got.holdings[0]!.symbol, "INFY");
    const add = await addHolding(api, newHolding(), NOW);
    assert.equal(add.ok, true);
    assert.deepEqual((row.holdings as LongTermHolding[]).map((h) => h.symbol).sort(), ["INFY", "TCS"]);
  });

  it("a failed write is reported, not silently kept", async () => {
    const { api, row } = io([]);
    row.failSave = true;
    assert.deepEqual(await addHolding(api, newHolding(), NOW), { ok: false, error: "SAVE_FAILED" });
  });

  it("deletes only the holding the user removes", async () => {
    const { api, row } = io([]);
    const a = await addHolding(api, newHolding({ symbol: "TCS" }), NOW);
    const b = await addHolding(api, newHolding({ symbol: "INFY" }), NOW);
    assert.equal(a.ok && b.ok, true);
    const del = await removeHolding(api, a.ok ? a.holding.id : "");
    assert.deepEqual(del, { ok: true });
    assert.deepEqual((row.holdings as LongTermHolding[]).map((h) => h.symbol), ["INFY"]);
    assert.deepEqual(await removeHolding(api, "missing"), { ok: false, error: "NOT_FOUND" });
  });
});

describe("long-term entry date", () => {
  beforeEach(() => resetLongTermSavedState());

  it("stores a backdated entry date and derives savedAt from it", async () => {
    const { api, row } = io([]);
    const r = await addHolding(api, newHolding({ entryDate: "2026-11-20" }), NOW);
    assert.equal(r.ok, true);
    const h = (row.holdings as LongTermHolding[])[0]!;
    assert.equal(h.entryDate, "2026-11-20");
    assert.equal(h.savedAt.slice(0, 10), "2026-11-20", "savedAt falls on the entry date (IST 09:15 is the same UTC day)");
  });

  it("rejects a future entry date and a malformed one", async () => {
    const { api, row } = io([]);
    const future = await addHolding(api, newHolding({ entryDate: "2026-12-05" }), NOW);
    assert.equal(future.ok, false);
    assert.match(future.ok ? "" : future.detail ?? "", /future/);
    const bad = await addHolding(api, newHolding({ entryDate: "30/11/2026" }), NOW);
    assert.equal(bad.ok, false);
    assert.equal(row.saves, 0, "nothing is written for an invalid entry date");
  });

  it("an edit to the entry date moves savedAt with it", async () => {
    const { api, row } = io([]);
    const added = await addHolding(api, newHolding(), NOW);
    const id = added.ok ? added.holding.id : "";
    const upd = await updateHolding(api, id, { entryDate: "2026-11-02" }, NOW);
    assert.equal(upd.ok, true);
    const h = (row.holdings as LongTermHolding[])[0]!;
    assert.equal(h.entryDate, "2026-11-02");
    assert.equal(h.savedAt.slice(0, 10), "2026-11-02");
  });
});

describe("long-term edit: entry price recalculates the review floor", () => {
  beforeEach(() => resetLongTermSavedState());

  it("moves the review level with the saved buffer when the entry changes", async () => {
    const { api } = io([]);
    const added = await addHolding(api, newHolding({ entryPrice: 200, reviewLevel: 188, reviewBufferFraction: 0.06 }), NOW);
    assert.equal(added.ok, true);
    const id = added.ok ? added.holding.id : "";
    const upd = await updateHolding(api, id, { entryPrice: 250 });
    assert.equal(upd.ok, true);
    assert.equal(upd.ok && upd.holding.reviewLevel, recalcLongTermReview(250, 0.06));
    assert.equal(upd.ok && upd.holding.quantity, 7, "quantity is kept when only the entry changes");
  });

  it("an explicit review level overrides the recalculated floor", async () => {
    const { api } = io([]);
    const added = await addHolding(api, newHolding({ entryPrice: 200, reviewLevel: 188, reviewBufferFraction: 0.06 }), NOW);
    const upd = await updateHolding(api, added.ok ? added.holding.id : "", { entryPrice: 250, reviewLevel: 240 });
    assert.equal(upd.ok && upd.holding.reviewLevel, 240);
  });

  it("the saved buffer is the same distance below the price at evaluation", () => {
    const buf = longTermBufferPct(200, 188);
    assert.equal(buf, 0.06);
    assert.equal(recalcLongTermReview(200, buf), 188);
  });
});
