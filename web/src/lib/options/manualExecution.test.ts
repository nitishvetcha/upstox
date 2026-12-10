import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cardMoney, maxEntryForNetRr, netAtStop, netAtTarget, minutesToSessionCutoff, quoteAgeSeconds, quoteBadge, spreadQuality, MIN_NET_RR,
} from "./manualExecution.ts";

describe("manual execution numbers", () => {
  it("max entry lands exactly on the minimum net R:R (1.5x) after costs", () => {
    const input = { target1: 30, stop: 10, lotSize: 75, costs: 100 };
    const e = maxEntryForNetRr(input)!;
    // Round-down to paise: the ratio at the ceiling is at least 1.5x and within a paisa of it.
    const reward = netAtTarget(e, input.target1, input.lotSize, input.costs);
    const risk = -netAtStop(e, input.stop, input.lotSize, input.costs);
    assert.ok(reward / risk >= MIN_NET_RR, `ratio ${reward / risk} must meet ${MIN_NET_RR}`);
    assert.ok(reward / risk < MIN_NET_RR + 0.01, "ceiling must not leave slack above the minimum");
  });

  it("max entry for the worked example is 16.66 (3125 / 187.5, rounded down to paise)", () => {
    assert.equal(maxEntryForNetRr({ target1: 30, stop: 10, lotSize: 75, costs: 100 }), 16.66);
  });

  it("returns null when no entry above the stop can meet the ratio", () => {
    // Target barely above stop: no entry clears 1.5x net after costs.
    assert.equal(maxEntryForNetRr({ target1: 11, stop: 10, lotSize: 75, costs: 100 }), null);
  });

  it("returns null for unusable inputs instead of a fake ceiling", () => {
    assert.equal(maxEntryForNetRr({ target1: 30, stop: 10, lotSize: 0, costs: 100 }), null);
    assert.equal(maxEntryForNetRr({ target1: Number.NaN, stop: 10, lotSize: 75, costs: 100 }), null);
  });

  it("MCX Crude option (lot 100): capital, max loss, breakeven and net rupees reconcile on one lot size", () => {
    // The 23:15 IST card: entry 3589.5, stop 2333.18, T1 5835.5, lot 100 bbl, round-trip charges 250.
    const m = cardMoney({ entry: 3589.5, stop: 2333.18, target1: 5835.5, strike: 5500, optionType: "CE", lotSize: 100, costs: 250 });
    assert.equal(m.capital, 358950);
    assert.equal(m.maxLoss, 358950); // entry × lot, not the per-unit premium
    assert.equal(m.breakeven, 5500 + 3589.5 + 2.5); // strike + premium + charges per unit
    assert.equal(m.netAtT1, (5835.5 - 3589.5) * 100 - 250); // 2,24,350
    assert.equal(m.netAtStop, Math.round(((2333.18 - 3589.5) * 100 - 250) * 100) / 100); // −1,25,882
    const pe = cardMoney({ entry: 3589.5, stop: 2333.18, target1: 5835.5, strike: 5500, optionType: "PE", lotSize: 100, costs: 250 });
    assert.equal(pe.breakeven, 5500 - 3589.5 - 2.5);
  });

  it("net rupees at target and stop include round-trip costs", () => {
    assert.equal(netAtTarget(16, 30, 75, 100), (30 - 16) * 75 - 100);
    assert.equal(netAtStop(16, 10, 75, 100), -((16 - 10) * 75 + 100));
  });

  it("spread quality: <=2% tight, 2-5% moderate, above 5% wide, unknown is null", () => {
    assert.equal(spreadQuality(1.2), "TIGHT");
    assert.equal(spreadQuality(2), "TIGHT");
    assert.equal(spreadQuality(3.4), "MODERATE");
    assert.equal(spreadQuality(5), "MODERATE");
    assert.equal(spreadQuality(5.1), "WIDE");
    assert.equal(spreadQuality(null), null);
  });

  it("quote age is seconds since the last trade, null when missing or invalid", () => {
    const now = new Date("2026-12-09T09:30:00Z");
    assert.equal(quoteAgeSeconds("2026-12-09T09:29:30.000Z", now), 30);
    assert.equal(quoteAgeSeconds(null, now), null);
    assert.equal(quoteAgeSeconds("not-a-time", now), null);
  });

  it("session cutoff: 15:15 IST for equity/index, 23:15 IST for MCX", () => {
    // 09:30 UTC = 15:00 IST
    const now = new Date("2026-12-09T09:30:00Z");
    assert.equal(minutesToSessionCutoff(now, "NIFTY"), 15);
    assert.equal(minutesToSessionCutoff(now, "CRUDEOIL"), 8 * 60 + 15);
    // After the cutoff the countdown stops at zero
    assert.equal(minutesToSessionCutoff(new Date("2026-12-09T10:30:00Z"), "NIFTY"), 0);
  });
});

describe("quoteBadge: quote freshness is the bid/ask response time, not the last print", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
  // MCX crude option: the scan quote is a minute old and last traded 20 minutes ago (the "1200s ago (STALE)" case).
  const scanned = { quoteResponseTime: ago(61), bid: 3570, ask: 3580, lastTradeTime: ago(1200) };

  it("(a) a manual Refresh with a fresh two-sided quote clears the stale badge even when the last trade is 20 minutes old", () => {
    assert.equal(quoteBadge(scanned, now).stale, true, "before the refresh: the scan quote is 61s old");
    const refreshed = { ...scanned, liveLtpAt: ago(2), liveBid: 3572, liveAsk: 3581, liveLastTradeTime: ago(1200) };
    const b = quoteBadge(refreshed, now);
    assert.equal(b.stale, false);
    assert.equal(b.text, "Quote: 2s ago · last trade 20m ago");
  });

  it("(b) a genuinely stale or one-sided feed still fails closed", () => {
    assert.equal(quoteBadge({ ...scanned, liveLtpAt: ago(75), liveBid: 3572, liveAsk: 3581 }, now).text.startsWith("Quote: 75s ago (STALE)"), true);
    const oneSided = quoteBadge({ ...scanned, liveLtpAt: ago(2), liveBid: 3572, liveAsk: null }, now);
    assert.equal(oneSided.stale, true);
    assert.match(oneSided.text, /no two-sided bid\/ask/);
    const unknown = quoteBadge({ bid: 1, ask: 2, lastTradeTime: ago(5) }, now);
    assert.deepEqual([unknown.known, unknown.stale], [false, true], "no response time: unknown, never live");
  });
});
