import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatchBuyAlert } from "./buyAlerts.ts";
import { indexesToCheck } from "./liveDecision.ts";
import { decide, type LiveSetup } from "../recommendations/decision.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";

const now = new Date("2026-12-16T11:00:00+05:30");
const opp = (over = {}) => ({ underlying: "NIFTY", grade: "A", createdAt: new Date(now.getTime() - 60_000).toISOString(), ...over }) as PaperOpportunity;
const trade = (over = {}) => ({ id: "t1", index: "nifty", expiry: "2026-12-29", status: "OPEN", legs: [{ side: "BUY", type: "CE", strike: 25100 }], ...over }) as unknown as PaperTrade;

function harness(trades: PaperTrade[] = []) {
  const claimed = new Set<string>(), sent: string[] = [], marked: string[] = [];
  let calls = 0;
  return {
    sent, marked, claimed, calls: () => calls,
    run: (ltp: number, ok = true, opps = [opp()]) => dispatchBuyAlert({
      now, opportunities: opps, trades,
      decision: async () => {
        calls++;
        const s: LiveSetup = {
          lane: "EXEC_V1", underlying: "NIFTY", strike: 25100, optionType: "CE", expiry: "2026-12-29", instrumentKey: "k", grade: "A", score: 80, entry: 100, stop: 70,
          target1: 160, lotSize: 65, maxEntry: 104, ltp, spreadPct: 0.5, quoteAt: now.toISOString(), scannedAt: now.toISOString(), dataLive: true,
        };
        return decide([s], { now, lockedOut: false }, now.toISOString());
      },
      claim: (k) => !claimed.has(k) && !!claimed.add(k),
      release: (k) => void claimed.delete(k),
      markAnnounced: (t) => void marked.push(t.id),
      send: async (text) => (ok && sent.push(text), ok),
    }),
  };
}

describe("Telegram BUY from the live decision", () => {
  it("sends once when a WAIT becomes a BUY, and never again that day", async () => {
    const h = harness();
    assert.equal(await h.run(110), 0);
    assert.equal(await h.run(101), 1);
    assert.equal(await h.run(101), 0);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0], /BUY \(1 LOT\)[\s\S]*NIFTY 25100 CE[\s\S]*Max entry:<\/b> ₹104\.00[\s\S]*14:15 IST/);
    assert.match(h.sent[0], /No exit alert will follow/);
    assert.equal(h.sent[0].split("\n")[1], "<b>🟦 EXEC-V1 · SAME DAY</b>");
    assert.match(h.sent[0], /Exit rule:<\/b>.*45 minutes/);
  });
  it("marks the open paper trade so its exit alert follows, also when the signal alert sent the contract first", async () => {
    const h = harness([trade()]);
    await h.run(101);
    assert.deepEqual(h.marked, ["t1"]);
    assert.doesNotMatch(h.sent[0], /No exit alert/);
    await h.run(101);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.marked, ["t1", "t1"]);
  });
  it("stays quiet when the lane alert already announced the trade", async () => {
    const h = harness([trade({ entryAlertStatus: "SENT" })]);
    assert.equal(await h.run(101), 0);
  });
  it("a failed send is retried", async () => {
    const h = harness();
    assert.equal(await h.run(101, false), 0);
    assert.equal(await h.run(101), 1);
  });
  it("makes no market call when nothing recent qualifies or the window is shut", async () => {
    const h = harness();
    for (const o of [opp({ grade: "B" }), opp({ underlying: "SENSEX" }), opp({ createdAt: "2026-12-16T04:00:00.000Z" })]) await h.run(101, true, [o]);
    assert.equal(h.calls(), 0);
    assert.deepEqual(indexesToCheck([opp()], now), ["NIFTY"]);
    const late = new Date("2026-12-16T15:00:00+05:30");
    assert.deepEqual(indexesToCheck([opp({ createdAt: late.toISOString() })], late), []);
  });
});
