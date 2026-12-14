// The live feed authorizes on the V3 endpoint, and only through the provider gate (SAFETY-03).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { UpstoxStreamClient, FEED_AUTHORIZE_PATH } from "./upstoxStreamClient.ts";
import { quoteManager } from "./streamingQuoteManager.ts";

const saved = process.env.MARKET_DATA_PROVIDER;
let client: UpstoxStreamClient | null = null;

beforeEach(() => {
  delete process.env.UPSTOX_ANALYTICS_TOKEN;
  delete process.env.DATABASE_URL;
  process.env.UPSTOX_TOKEN_FILE = "/nonexistent/upstox-authorize-test-token.json";
});

afterEach(() => {
  client?.stop();
  client = null;
  quoteManager.clear();
  if (saved === undefined) delete process.env.MARKET_DATA_PROVIDER;
  else process.env.MARKET_DATA_PROVIDER = saved;
});

describe("feed authorize endpoint", () => {
  it("is the V3 path, and the request goes to the Upstox host", () => {
    assert.equal(FEED_AUTHORIZE_PATH, "/v3/feed/market-data-feed/authorize");
  });

  it("live mode authorizes against V3 and no V2 request is sent", async (t) => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: unknown) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: "success", data: {} }), { status: 200 });
    });
    t.mock.method(console, "warn", () => {});

    client = new UpstoxStreamClient();
    // No authorizedRedirectUri in the reply, so connectRealFeed stops before opening any socket.
    await client.connectRealFeed("test-token");

    assert.deepEqual(urls, ["https://api.upstox.com/v3/feed/market-data-feed/authorize"]);
  });

  it("outside live mode the authorize request is never sent, and the offline simulation runs", async (t) => {
    delete process.env.MARKET_DATA_PROVIDER;
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 200 }));
    t.mock.method(console, "warn", () => {});

    client = new UpstoxStreamClient({ simulationIntervalMs: 60_000 });
    await client.connectRealFeed("test-token");

    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(client.getStatus(), "SIMULATION");
  });
});
