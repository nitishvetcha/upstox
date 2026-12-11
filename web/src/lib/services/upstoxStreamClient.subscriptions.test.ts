// Option keys added for depth checks: capped in total, and dropped at the IST day rollover so they do not accumulate.
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { MAX_SUBSCRIBED_KEYS, UpstoxStreamClient } from "./upstoxStreamClient.ts";

const DAY1 = new Date("2026-12-14T10:00:00+05:30");
const DAY2 = new Date("2026-12-15T10:00:00+05:30");
const keys = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `NSE_FO|${prefix}${i}`);

describe("subscription frame (Upstox V3 request structure)", () => {
  // Captures the bytes the client writes to a fake open socket.
  function sentFrames(client: UpstoxStreamClient): Array<Record<string, unknown>> {
    const sent: Array<Record<string, unknown>> = [];
    (client as unknown as { ws: unknown }).ws = { readyState: 1, send: (b: Buffer) => sent.push(JSON.parse(Buffer.from(b).toString("utf-8"))) };
    (client as unknown as { sendSubscriptionFrame: () => void }).sendSubscriptionFrame();
    return sent;
  }

  it("puts mode and instrumentKeys under data, never under params", () => {
    const client = new UpstoxStreamClient();
    client.subscribeInstruments(["NSE_FO|FRAME-1"], DAY1);
    const [frame] = sentFrames(client);
    assert.equal(frame!.method, "sub");
    assert.equal(frame!.params, undefined, "params is the wrong key for Upstox V3");
    const data = frame!.data as { mode: string; instrumentKeys: string[] };
    assert.equal(data.mode, "full");
    assert.ok(data.instrumentKeys.includes("NSE_FO|FRAME-1"));
  });

  it("logs the raw subscription frame at connect only when UPSTOX_WS_DEBUG=1", () => {
    const log = mock.method(console, "log", () => {});
    try {
      const client = new UpstoxStreamClient();
      process.env.UPSTOX_WS_DEBUG = "0";
      sentFrames(client);
      assert.equal(log.mock.callCount(), 0, "off by default");
      process.env.UPSTOX_WS_DEBUG = "1";
      sentFrames(client);
      assert.equal(log.mock.callCount(), 1);
      assert.match(String(log.mock.calls[0]!.arguments[0]), /^WS_SUB_FRAME \{.*"data":/);
    } finally {
      delete process.env.UPSTOX_WS_DEBUG;
      log.mock.restore();
    }
  });
});

describe("live subscription: option keys", () => {
  it("never holds more than MAX_SUBSCRIBED_KEYS in total", () => {
    const client = new UpstoxStreamClient();
    client.subscribeInstruments(keys("CAP", MAX_SUBSCRIBED_KEYS + 200), DAY1);
    assert.equal(client.getSubscribedInstruments().length, MAX_SUBSCRIBED_KEYS);
    assert.ok(client.getSubscribedInstruments().includes("NSE_INDEX|Nifty 50"), "the index base set is always kept");
  });

  it("drops the previous day's option keys at the IST day rollover", () => {
    const client = new UpstoxStreamClient();
    client.subscribeInstruments(keys("D1-", 5), DAY1);
    assert.ok(client.getSubscribedInstruments().includes("NSE_FO|D1-0"));
    client.subscribeInstruments(["NSE_FO|D2-0"], DAY2);
    const now = client.getSubscribedInstruments();
    assert.ok(!now.some((k) => k.startsWith("NSE_FO|D1-")), "yesterday's keys are gone");
    assert.ok(now.includes("NSE_FO|D2-0"));
  });

  it("logs the cap on first refusal, and again 30 minutes later while it is still full", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const client = new UpstoxStreamClient();
      client.subscribeInstruments(keys("R", MAX_SUBSCRIBED_KEYS), DAY1);
      const t0 = DAY1.getTime();
      client.subscribeInstruments(["NSE_FO|X1"], new Date(t0));
      assert.equal(warn.mock.callCount(), 1, "first refusal logs");
      client.subscribeInstruments(["NSE_FO|X2"], new Date(t0 + 10 * 60_000));
      assert.equal(warn.mock.callCount(), 1, "a refusal 10 minutes later does not repeat the line");
      client.subscribeInstruments(["NSE_FO|X3"], new Date(t0 + 31 * 60_000));
      assert.equal(warn.mock.callCount(), 2, "still capped 31 minutes later: logged again");
    } finally {
      warn.mock.restore();
    }
  });

  it("frees the cap at the rollover, so the new day can subscribe again", () => {
    const client = new UpstoxStreamClient();
    client.subscribeInstruments(keys("FULL", MAX_SUBSCRIBED_KEYS), DAY1);
    client.subscribeInstruments(["NSE_FO|LATE-1"], DAY1);
    assert.ok(!client.getSubscribedInstruments().includes("NSE_FO|LATE-1"), "refused past the cap on day one");
    client.subscribeInstruments(["NSE_FO|NEXT-1"], DAY2);
    assert.ok(client.getSubscribedInstruments().includes("NSE_FO|NEXT-1"));
  });
});
