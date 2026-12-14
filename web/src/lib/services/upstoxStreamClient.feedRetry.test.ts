// Live feed resilience. Under MARKET_DATA_PROVIDER=upstox a failed authorize is retried on a backoff ladder and never
// replaced with simulated prices. Frames that fail to decode are counted and reported, not swallowed. A frame that
// carries a book stamps the depth the bot's health record reads.
import { describe, it, beforeEach, afterEach } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { UpstoxStreamClient } from "./upstoxStreamClient.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { buildBotDepthRecord } from "./botDepthHealthWriter.ts";
import { encodeFeedResponse } from "../liveEvidence/wsDecoder.ts";

const ENV_KEYS = ["MARKET_DATA_PROVIDER", "UPSTOX_ANALYTICS_TOKEN", "UPSTOX_TOKEN_FILE", "DATABASE_URL"] as const;
const saved: Record<string, string | undefined> = {};
let client: UpstoxStreamClient | null = null;

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.UPSTOX_ANALYTICS_TOKEN;
  delete process.env.DATABASE_URL;
  process.env.UPSTOX_TOKEN_FILE = "/nonexistent/upstox-stream-test-token.json";
});

afterEach(() => {
  client?.stop();
  client = null;
  quoteManager.clear();
  for (const k of ENV_KEYS) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// Records each setTimeout delay and still schedules the real timer, so stop() can clear it.
function captureTimeouts(t: TestContext): number[] {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((cb: () => void, ms?: number) => {
    delays.push(Number(ms ?? 0));
    return real(cb, ms);
  }) as typeof setTimeout);
  return delays;
}

function captureConsole(t: TestContext, method: "warn" | "log"): string[] {
  const lines: string[] = [];
  t.mock.method(console, method, (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return lines;
}

function indexFrame(now: number): Uint8Array {
  return encodeFeedResponse({
    type: "live_feed",
    currentTs: now,
    feeds: { "NSE_INDEX|Nifty 50": { requestMode: "ltpc", ltpc: { ltp: 24000, ltt: now } } },
  });
}

describe("live feed retry (MARKET_DATA_PROVIDER=upstox)", () => {
  it("a rejected authorize retries on the 5s step, logs the HTTP status, and never simulates", async (t) => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    t.mock.method(globalThis, "fetch", async () => new Response("denied", { status: 503 }));
    const delays = captureTimeouts(t);
    const warns = captureConsole(t, "warn");

    client = new UpstoxStreamClient();
    const ok = await client.connectRealFeed("test-token");

    assert.equal(ok, false);
    assert.notEqual(client.getStatus(), "SIMULATION");
    assert.ok(delays.includes(5_000), `expected a 5s retry, saw ${delays.join(",")}`);
    assert.ok(
      warns.some((l) => l.includes("Feed authorization failed with HTTP 503") && l.includes("retry 1 in 5s")),
      warns.join("\n"),
    );
  });

  it("a missing token in live mode waits on the retry ladder instead of simulating", async (t) => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    const delays = captureTimeouts(t);

    client = new UpstoxStreamClient();
    await client.ensureStarted();

    assert.notEqual(client.getStatus(), "SIMULATION");
    assert.ok(delays.includes(5_000), `expected a 5s retry, saw ${delays.join(",")}`);
  });

  it("the retry ladder steps 5s, 15s, 30s, 60s and then holds at 60s", (t) => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    const delays = captureTimeouts(t);

    client = new UpstoxStreamClient();
    const internal = client as unknown as { scheduleFeedRetry(reason: string): void; reconnectTimer: NodeJS.Timeout | null };
    for (let i = 0; i < 5; i++) {
      internal.scheduleFeedRetry("probe");
      clearTimeout(internal.reconnectTimer ?? undefined);
      internal.reconnectTimer = null;
    }

    assert.deepEqual(delays, [5_000, 15_000, 30_000, 60_000, 60_000]);
  });

  it("outside live mode the offline simulation fallback still runs when no token is present", async () => {
    delete process.env.MARKET_DATA_PROVIDER;
    client = new UpstoxStreamClient({ simulationIntervalMs: 60_000 });
    await client.ensureStarted();
    assert.equal(client.getStatus(), "SIMULATION");
  });
});

describe("feed diagnostics", () => {
  it("a frame that fails to decode is counted and reported, and never throws", (t) => {
    client = new UpstoxStreamClient();
    const logs = captureConsole(t, "log");

    assert.doesNotThrow(() => client!.handleBinaryMessage(new Uint8Array([0xff, 0x01, 0x02])));

    // Close the 60s diagnostic window, then a good frame flushes the summary line.
    const diag = (client as unknown as { diag: { windowStartMs: number } }).diag;
    diag.windowStartMs = Date.now() - 61_000;
    client.handleBinaryMessage(indexFrame(Date.now()));

    const line = logs.find((l) => l.startsWith("FEED_DIAG"));
    assert.ok(line, `expected a FEED_DIAG line, saw: ${logs.join(" | ")}`);
    assert.match(line, /decodeErrors=1/);
    assert.match(line, /ticks=1/);
  });

  it("a frame that carries bidAskQuote stamps a depth book that the bot health record reads as websocket", () => {
    const key = "NSE_FO|FEED_DEPTH_CE";
    const now = Date.now();
    const bytes = encodeFeedResponse({
      type: "live_feed",
      currentTs: now,
      feeds: {
        [key]: {
          requestMode: "full_d5",
          fullFeed: {
            marketFF: {
              ltpc: { ltp: 100, ltt: now },
              marketLevel: { bidAskQuote: [{ bidQ: 10, bidP: 99.5, askQ: 10, askP: 100.5 }] },
            },
          },
        },
      },
    });

    client = new UpstoxStreamClient();
    client.handleBinaryMessage(bytes);

    const q = quoteManager.getQuote(key);
    assert.equal(q?.bid, 99.5);
    assert.equal(q?.ask, 100.5);
    assert.equal(q?.depthFeedTs, now);
    assert.equal(buildBotDepthRecord(quoteManager.getAllQuotes(), "STREAMING", now).source, "websocket");
  });
});
