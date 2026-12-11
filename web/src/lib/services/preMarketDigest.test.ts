// 08:50 IST pre-market digest: window, VIX regime wording, message content, and once-per-day delivery.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { clearAlertCache, wasAlertRemembered } from "./notificationService.ts";
import { buildPreMarketDigest, inDigestWindow, runPreMarketDigest, vixRegime } from "./preMarketDigest.ts";

// IST is UTC+5:30. 2026-12-10 is a Thursday trading day.
const ist = (hhmm: string, day = "2026-12-10") => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.parse(`${day}T00:00:00Z`) + ((h * 60 + m) - 330) * 60_000);
};

describe("inDigestWindow", () => {
  it("is 08:50 to before 09:05 IST on a trading day", () => {
    assert.equal(inDigestWindow(ist("08:49")), false);
    assert.equal(inDigestWindow(ist("08:50")), true);
    assert.equal(inDigestWindow(ist("09:04")), true);
    assert.equal(inDigestWindow(ist("09:05")), false);
  });

  it("is closed on a weekend", () => {
    assert.equal(inDigestWindow(ist("08:55", "2026-12-12")), false, "Saturday");
  });
});

describe("vixRegime", () => {
  it("reads unknown when VIX is missing, never a green reading", () => {
    assert.match(vixRegime(null), /^UNKNOWN/);
    assert.match(vixRegime(Number.NaN), /^UNKNOWN/);
  });

  it("at or below 18 the candle lab is active; above 18 it stands down", () => {
    assert.match(vixRegime(17.42), /ACTIVE/);
    assert.match(vixRegime(18), /ACTIVE/);
    assert.match(vixRegime(18.01), /GATED: 5m Candle Lab stands down/);
  });
});

describe("buildPreMarketDigest", () => {
  const base = { day: "2026-12-10", vix: 16.5, headroomRs: 3200, lockedOut: false, cautionSymbols: [] as string[] };

  it("lists the three sections with the guarded lots and the headroom against the ₹5,000 cap", () => {
    const text = buildPreMarketDigest(base);
    assert.ok(text.startsWith("🌅 <b>PRE-MARKET DIGEST</b> · 2026-12-10 · 08:50 IST"));
    assert.ok(text.includes("1) India VIX:</b> 16.50 · ACTIVE"));
    assert.ok(text.includes("NIFTY 65 · BANKNIFTY 30 · FINNIFTY 60"));
    assert.ok(text.includes("₹3,200 of ₹5,000"));
    assert.ok(text.includes("3) Long-term caution today:</b> none"));
  });

  it("a tripped breaker reads locked out, and unknown headroom reads unknown", () => {
    assert.ok(buildPreMarketDigest({ ...base, lockedOut: true }).includes("LOCKED OUT for today"));
    assert.ok(buildPreMarketDigest({ ...base, headroomRs: null, lockedOut: null }).includes("Daily max-loss headroom:</b> unknown"));
  });

  it("names the held stocks with a corporate event today, escaped for Telegram", () => {
    assert.ok(buildPreMarketDigest({ ...base, cautionSymbols: ["RELIANCE", "A&B"] }).includes("RELIANCE, A&amp;B"));
  });
});

describe("runPreMarketDigest", () => {
  before(() => clearAlertCache());

  const deps = (sent: string[], ok = true) => ({
    trades: [],
    vix: async () => 16,
    cautionSymbols: async () => [],
    send: async (t: string) => (sent.push(t), ok),
  });

  it("sends once per trading day, even across many ticks", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runPreMarketDigest(ist("08:52"), deps(sent)), true);
    assert.equal(await runPreMarketDigest(ist("08:53"), deps(sent)), false);
    assert.equal(await runPreMarketDigest(ist("09:00"), deps(sent)), false);
    assert.equal(sent.length, 1);
    assert.ok(wasAlertRemembered("PREMARKET|2026-12-10"));
  });

  it("a failed send releases the day's claim, so a later tick in the window retries", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runPreMarketDigest(ist("08:51"), deps(sent, false)), false);
    assert.equal(wasAlertRemembered("PREMARKET|2026-12-10"), false);
    assert.equal(await runPreMarketDigest(ist("08:58"), deps(sent, true)), true);
  });

  it("never sends outside the window", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runPreMarketDigest(ist("10:00"), deps(sent)), false);
    assert.equal(sent.length, 0);
  });
});
