import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { evaluateAlertGuard, MAX_SIGNAL_AGE_MS } from "./alertGuard.ts";

describe("alert guard (pure)", () => {
  const base = { nowMs: 1_000_000_000, direction: "LONG_CALL", target1: 160, stop: 60 };

  it("passes a fresh signal with premium between stop and target", () => {
    assert.deepEqual(evaluateAlertGuard({ ...base, signalAtMs: base.nowMs - 30_000, liveLtp: 110 }), { ok: true });
  });

  it("suppresses a signal older than 3 minutes as STALE_SIGNAL", () => {
    const r = evaluateAlertGuard({ ...base, signalAtMs: base.nowMs - MAX_SIGNAL_AGE_MS - 1, liveLtp: 110 });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, "STALE_SIGNAL");
  });

  it("suppresses when live premium has already crossed Target 1 as ALREADY_MOVED", () => {
    const r = evaluateAlertGuard({ ...base, signalAtMs: base.nowMs, liveLtp: 165 });
    assert.equal(!r.ok && r.code, "ALREADY_MOVED");
  });

  it("suppresses when live premium has already crossed the stop as ALREADY_MOVED", () => {
    const r = evaluateAlertGuard({ ...base, signalAtMs: base.nowMs, liveLtp: 55 });
    assert.equal(!r.ok && r.code, "ALREADY_MOVED");
  });

  it("skips the premium check when no live LTP is supplied or LTP is zero (no trade)", () => {
    assert.equal(evaluateAlertGuard({ ...base, signalAtMs: base.nowMs, liveLtp: null }).ok, true);
    assert.equal(evaluateAlertGuard({ ...base, signalAtMs: base.nowMs, liveLtp: 0 }).ok, true);
  });
});

// Dispatch tests: a stubbed fetch counts Telegram sends. Each pick has a unique id, so the alert cache cannot leak across tests.
const sent: string[] = [];
const realFetch = globalThis.fetch;
let notify: typeof import("./notificationService.ts").notifyOpportunitySignal;

before(async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:test";
  process.env.TELEGRAM_CHAT_ID = "42";
  process.env.NOTIFICATION_ENABLED = "true";
  process.env.NOTIFICATION_MIN_GRADE = "A";
  delete process.env.DISCORD_WEBHOOK_URL;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  ({ notifyOpportunitySignal: notify } = await import("./notificationService.ts"));
});

after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  delete process.env.NOTIFICATION_ENABLED;
  delete process.env.NOTIFICATION_MIN_GRADE;
});

function pick(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, underlying: "NIFTY", strike: 22100, optionType: "CE", strategyType: "LONG_CALL", expiry: "2099-12-31",
    direction: "BULLISH", grade: "A", confidence: 70, opportunityScore: 70, entry: 100, stop: 60,
    target1: 160, target2: 200, rr: 1.6, reasons: ["test"], spread: 0.8,
    ...overrides,
  } as never;
}

describe("Telegram pick alerts: instant, per-pick, guarded", () => {
  it("dispatches a new pick immediately, with signal and sent times in the message", async () => {
    sent.length = 0;
    const r = await notify(pick("pick-instant-1"), { verifiedChain: true, underlying: "NIFTY", signalAt: new Date().toISOString(), liveLtp: 110 });
    assert.equal(r.telegram, true, r.error ?? r.reason);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Signal Time:/);
    assert.match(sent[0], /Alert Sent:/);
  });

  it("deduplicates strictly by pick id: the same pick is not sent twice", async () => {
    sent.length = 0;
    await notify(pick("pick-dup-1"), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "NIFTY", liveLtp: 110 });
    const again = await notify(pick("pick-dup-1"), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "NIFTY", liveLtp: 110 });
    assert.equal(again.alerted, false);
    assert.match(again.reason ?? "", /Already alerted/);
    assert.equal(sent.length, 1);
  });

  it("sends back-to-back picks with the same strike and grade without a global throttle", async () => {
    sent.length = 0;
    const a = await notify(pick("pick-b2b-a"), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "NIFTY", liveLtp: 110 });
    const b = await notify(pick("pick-b2b-b"), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "NIFTY", liveLtp: 110 });
    assert.equal(a.telegram, true);
    assert.equal(b.telegram, true);
    assert.equal(sent.length, 2);
  });

  it("suppresses a stale signal and sends nothing", async () => {
    sent.length = 0;
    const old = new Date(Date.now() - 4 * 60_000).toISOString();
    const r = await notify(pick("pick-stale-1"), { verifiedChain: true, underlying: "NIFTY", signalAt: old, liveLtp: 110 });
    assert.equal(r.alerted, false);
    assert.match(r.reason ?? "", /STALE_SIGNAL/);
    assert.equal(sent.length, 0);
  });

  it("suppresses a pick whose premium has already reached Target 1", async () => {
    sent.length = 0;
    const r = await notify(pick("pick-moved-1"), { verifiedChain: true, underlying: "NIFTY", signalAt: new Date().toISOString(), liveLtp: 170 });
    assert.equal(r.alerted, false);
    assert.match(r.reason ?? "", /ALREADY_MOVED/);
    assert.equal(sent.length, 0);
  });
});

describe("Telegram alerts across segments", () => {
  it("dispatches MCX GOLDM picks immediately and labels the MCX segment", async () => {
    sent.length = 0;
    const r = await notify(pick("pick-goldm-1", { underlying: "GOLDM", strike: 150000 }), {
      verifiedChain: true, underlying: "GOLDM", signalAt: new Date().toISOString(), liveLtp: 110,
    });
    assert.equal(r.telegram, true, r.error ?? r.reason);
    assert.match(sent[0], /MCX Commodity/);
    assert.match(sent[0], /Entry:/);
    assert.match(sent[0], /Target 1:/);
    assert.match(sent[0], /Stop Loss:/);
  });

  it("dispatches back-to-back NIFTY and GOLDM picks without blocking each other", async () => {
    sent.length = 0;
    const a = await notify(pick("pick-mix-nifty"), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "NIFTY", liveLtp: 110 });
    const b = await notify(pick("pick-mix-goldm", { underlying: "GOLDM" }), { verifiedChain: true, signalAt: new Date().toISOString(), underlying: "GOLDM", liveLtp: 110 });
    assert.equal(a.telegram, true);
    assert.equal(b.telegram, true);
  });

  it("sends the Swing EOD pick once per symbol and signal date", async () => {
    sent.length = 0;
    const { sendSwingPickAlert } = await import("./notificationService.ts");
    const swing = {
      symbol: "TESTSWING", setupType: "BREAKOUT" as const, signalDate: "2099-01-05", referenceEntry: 100, qty: 100,
      stopLoss: 95, stopPct: 5, target: 125, breakevenTrigger: 107.5, maxExitDate: "2099-01-26",
      rsVsNiftyPct: 1.2, volumeRatio: 1.5,
    };
    const first = await sendSwingPickAlert(swing);
    const second = await sendSwingPickAlert(swing);
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, false);
    assert.match(second.error ?? "", /Already alerted/);
    assert.match(sent[0], /Segment:<\/b> NSE Equity/);
  });
});
