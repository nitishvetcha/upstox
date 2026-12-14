// Phase 3 — Upstox Protobuf WebSocket Streaming Client
// Manages real-time market data feed connection, Protobuf binary decoding,
// auto-reconnection, and fallback simulation mode for offline/paper trading.

import { decodeFeedResponse, normaliseFeeds, type NormalisedFeed } from "../liveEvidence/wsDecoder.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { getAccessToken } from "./upstoxAuth.ts";
import { ALL_UNDERLYINGS, getActiveUnderlyingKey, INSTRUMENTS, COMMODITIES, isIndexId } from "./instrumentRegistry.ts";
import { commodityMarketStatus, istToday, marketStatus, MIN_LTT_EPOCH_MS } from "../time.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";

// Upstox retired the V2 authorize endpoint (HTTP 410 Gone). V3 returns the same authorizedRedirectUri shape.
export const FEED_AUTHORIZE_PATH = "/v3/feed/market-data-feed/authorize";

// Upstox V3 Full mode, individual limit: 2000 keys (the doc's 1500 is the combined limit, which applies only when
// categories are mixed). This client sends a single mode, "full", so the individual figure applies. The doc does not
// name the plan for this table: verify the figure on the account.
export const MAX_SUBSCRIBED_KEYS = 2000;
const CAP_LOG_INTERVAL_MS = 30 * 60_000;
// Live mode (MARKET_DATA_PROVIDER=upstox) retries a failed feed on this ladder, then every 60s, until the socket authorizes.
export const FEED_RETRY_LADDER_MS = [5_000, 15_000, 30_000, 60_000];
const FEED_DIAG_WINDOW_MS = 60_000;
// Live mode never substitutes simulated prices: a feed failure is retried, not simulated.
const upstoxMode = (): boolean => process.env.MARKET_DATA_PROVIDER === "upstox";

// One quote-manager input per feed with a last price. The frame's currentTs travels with the feed so the depth gate can age the book.
export function tickInputsOf(normalised: { currentTs: number | null; feeds: NormalisedFeed[] }): Parameters<typeof quoteManager.ingestTick>[0][] {
  const out: Parameters<typeof quoteManager.ingestTick>[0][] = [];
  for (const feed of normalised.feeds) {
    if (feed.ltp == null) continue;
    out.push({
      instrumentKey: feed.instrumentKey,
      ltp: feed.ltp,
      ltt: feed.ltt ?? undefined, // no exchange time: left unset, never the wall clock (the quote manager stores 0)
      bid: feed.bids[0]?.price ?? null,
      ask: feed.asks[0]?.price ?? null,
      feedTs: normalised.currentTs,
      volume: feed.vtt,
      oi: feed.oi,
      iv: feed.iv,
      delta: feed.greeks?.delta ?? null,
    });
  }
  return out;
}

export type StreamClientStatus =
  | "DISCONNECTED"
  | "CONNECTING"
  | "CONNECTED"
  | "STREAMING"
  | "SIMULATION"
  | "ERROR";

export interface StreamClientOptions {
  autoReconnect?: boolean;
  reconnectIntervalMs?: number;
  simulationIntervalMs?: number;
  instruments?: string[];
}

export class UpstoxStreamClient {
  private status: StreamClientStatus = "DISCONNECTED";
  private ws: WebSocket | null = null;
  private dynamicKeys: Set<string> = new Set(); // option keys added by subscribeInstruments, cleared each IST day
  private dynamicDay: string | null = null;
  private refusedKeys = 0; // option keys refused by the cap today
  private capLoggedAtMs: number | null = null; // last SUBSCRIPTION_CAP_REACHED line
  private debugFirstFrameLogged = false; // UPSTOX_WS_DEBUG=1: one first-frame line per connection
  private feedRetryAttempts = 0; // position on FEED_RETRY_LADDER_MS; reset when a socket opens
  private diag = { frames: 0, ticks: 0, ticksWithBook: 0, decodeErrors: 0, lastDecodeError: "", windowStartMs: 0 };
  private subscribedInstruments: Set<string> = new Set([
    "NSE_INDEX|Nifty 50",
    "NSE_INDEX|Nifty Bank",
    "NSE_INDEX|Nifty Fin Service",
    "NSE_INDEX|NIFTY MID SELECT",
    "BSE_INDEX|SENSEX",
    "BSE_INDEX|BANKEX",
  ]);
  private simulationTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private fastQuoteTimer: NodeJS.Timeout | null = null;
  private fastQuoteRunning = false;
  private stopped = false;
  private options: Required<StreamClientOptions>;

  constructor(options?: StreamClientOptions) {
    this.options = {
      autoReconnect: options?.autoReconnect ?? true,
      reconnectIntervalMs: options?.reconnectIntervalMs ?? 5000,
      simulationIntervalMs: options?.simulationIntervalMs ?? 1000,
      instruments: options?.instruments ?? [
        "NSE_INDEX|Nifty 50",
        "NSE_INDEX|Nifty Bank",
      ],
    };
    for (const inst of this.options.instruments) {
      this.subscribedInstruments.add(inst);
    }
  }

  public getStatus(): StreamClientStatus {
    return this.status;
  }

  public getSubscribedInstruments(): string[] {
    return Array.from(this.subscribedInstruments);
  }

  /**
   * Adds option keys to the live subscription. Keys not yet subscribed go out in a new frame when the socket is open;
   * otherwise on the next connect. Keys past MAX_SUBSCRIBED_KEYS are refused: their entries stay NO_DEPTH_QUOTE.
   */
  public subscribeInstruments(keys: string[], now: Date = new Date()): void {
    this.rollDynamicDay(now);
    let added = false;
    for (const key of keys) {
      if (!key || this.subscribedInstruments.has(key)) continue;
      if (this.subscribedInstruments.size >= MAX_SUBSCRIBED_KEYS) {
        this.refusedKeys++;
        this.logCapIfDue(now);
        continue;
      }
      this.subscribedInstruments.add(key);
      this.dynamicKeys.add(key);
      added = true;
    }
    if (added) this.sendSubscriptionFrame();
  }

  // Logged on the first refusal, then again every 30 minutes while the set stays at the cap, so a long run stays visible.
  private logCapIfDue(now: Date): void {
    if (this.capLoggedAtMs !== null && now.getTime() - this.capLoggedAtMs < CAP_LOG_INTERVAL_MS) return;
    this.capLoggedAtMs = now.getTime();
    logEvent("warn", "SUBSCRIPTION_CAP_REACHED", { cap: MAX_SUBSCRIBED_KEYS, refusedKeys: this.refusedKeys, day: this.dynamicDay, at: now.toISOString() });
  }

  // Option keys do not carry over to the next IST day. The server keeps every key it was sent on a connection, so
  // dropping them locally is not enough: the socket is closed, and the reconnect subscribes to the base set only.
  private rollDynamicDay(now: Date): void {
    const day = istToday(now);
    if (day === this.dynamicDay) return;
    const hadDynamic = this.dynamicKeys.size > 0;
    for (const key of this.dynamicKeys) this.subscribedInstruments.delete(key);
    this.dynamicKeys.clear();
    this.dynamicDay = day;
    this.refusedKeys = 0;
    this.capLoggedAtMs = null;
    if (hadDynamic && this.ws) {
      try { this.ws.close(); } catch {}
    }
  }

  /**
   * Ensures the streaming engine is active.
   * If real Upstox token is available, initiates WebSocket connection;
   * otherwise starts high-frequency simulated market feed so local/paper UI remains live.
   */
  public async ensureStarted(): Promise<void> {
    this.stopped = false;
    // Sync active commodity instrument keys (resolved contracts or defaults) into subscriptions
    for (const id of ALL_UNDERLYINGS) {
      const key = getActiveUnderlyingKey(id);
      if (key) this.subscribedInstruments.add(key);
    }

    if (this.status === "STREAMING" || this.status === "CONNECTING" || this.status === "SIMULATION") {
      return;
    }

    const token = await getAccessToken();
    if (token) {
      this.scheduleFastQuotePoll();
      await this.connectRealFeed(token);
    } else if (upstoxMode()) {
      this.scheduleFeedRetry("no Upstox access token");
    } else {
      this.startSimulationFeed();
    }
  }

  /**
   * Connects to Upstox Authorized Protobuf WebSocket feed.
   */
  public async connectRealFeed(token: string): Promise<boolean> {
    this.status = "CONNECTING";
    try {
      // 1. Request Authorized WebSocket Redirect URI from Upstox API
      assertUpstoxNetworkAllowed(FEED_AUTHORIZE_PATH); // SAFETY-03: every Upstox request passes the provider gate
      const authRes = await fetch(`${UPSTOX_API_BASE}${FEED_AUTHORIZE_PATH}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });

      if (!authRes.ok) {
        throw new Error(`Feed authorization failed with HTTP ${authRes.status}`);
      }

      const authData = (await authRes.json()) as {
        data?: { authorizedRedirectUri?: string };
      };
      const wsUrl = authData.data?.authorizedRedirectUri;
      if (!wsUrl) {
        throw new Error("No authorizedRedirectUri returned by Upstox feed API");
      }

      // 2. Open WebSocket connection using runtime WebSocket
      if (typeof globalThis.WebSocket === "undefined") {
        throw new Error("WebSocket client not available in current environment");
      }

      const ws = new globalThis.WebSocket(wsUrl);
      this.ws = ws;

      ws.binaryType = "arraybuffer";

      ws.onopen = () => {
        this.status = "CONNECTED";
        this.debugFirstFrameLogged = false;
        this.feedRetryAttempts = 0;
        this.sendSubscriptionFrame();
      };

      ws.onmessage = (event: MessageEvent) => {
        try {
          if (event.data instanceof ArrayBuffer) {
            this.handleBinaryMessage(new Uint8Array(event.data));
          } else if (typeof Buffer !== "undefined" && Buffer.isBuffer(event.data)) {
            this.handleBinaryMessage(new Uint8Array(event.data));
          }
        } catch {
          // Prevent malformed frame from breaking socket
        }
      };

      ws.onerror = () => {
        this.status = "ERROR";
      };

      ws.onclose = () => {
        this.status = "DISCONNECTED";
        this.ws = null;
        if (this.options.autoReconnect) {
          if (upstoxMode()) this.scheduleFeedRetry("feed socket closed");
          else this.scheduleReconnect();
        }
      };

      return true;
    } catch (err) {
      this.status = "ERROR";
      if (upstoxMode()) {
        // Live mode: keep the REST quote poll running and retry the socket. Never simulate.
        const reason = err instanceof Error ? err.message : String(err);
        this.scheduleFastQuotePoll();
        this.scheduleFeedRetry(reason);
      } else {
        // Fallback to simulation feed in offline/dev mode only
        this.startSimulationFeed();
      }
      return false;
    }
  }

  /**
   * Sends subscription frame to Upstox WebSocket feed in full mode.
   */
  private sendSubscriptionFrame(): void {
    if (!this.ws || this.ws.readyState !== 1) return; // 1 = OPEN
    // Upstox V3 reads the subscription body from "data" (the official request structure). "params" is silently ignored.
    const payload = {
      guid: `sub_${Date.now()}`,
      method: "sub",
      data: {
        mode: "full",
        instrumentKeys: Array.from(this.subscribedInstruments),
      },
    };
    try {
      const jsonStr = JSON.stringify(payload);
      if (process.env.UPSTOX_WS_DEBUG === "1") console.log(`WS_SUB_FRAME ${jsonStr}`);
      if (typeof Buffer !== "undefined") {
        this.ws.send(Buffer.from(jsonStr, "utf-8"));
      } else {
        this.ws.send(new TextEncoder().encode(jsonStr));
      }
      this.status = "STREAMING";
    } catch {
      // Ignored
    }
  }

  /**
   * Decodes incoming binary Protobuf feed frame and ingests into StreamingQuoteManager.
   */
  public handleBinaryMessage(bytes: Uint8Array): void {
    let inputs: ReturnType<typeof tickInputsOf>;
    try {
      inputs = tickInputsOf(normaliseFeeds(decodeFeedResponse(bytes)));
    } catch (err) {
      // A frame that does not decode is dropped, but counted and reported so a schema or feed change is visible.
      this.noteFrame(0, 0, err instanceof Error ? err.message : String(err));
      return;
    }
    const withBook = inputs.filter((i) => i.bid != null && i.ask != null && i.feedTs != null).length;
    if (process.env.UPSTOX_WS_DEBUG === "1" && !this.debugFirstFrameLogged) {
      this.debugFirstFrameLogged = true;
      console.log(`WS_FIRST_FRAME bytes=${bytes.length} ticks=${inputs.length} withBookAndFeedTs=${withBook}`);
    }
    try {
      for (const input of inputs) quoteManager.ingestTick(input);
    } catch (err) {
      this.noteFrame(0, 0, `ingest: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.status = "STREAMING";
    this.noteFrame(inputs.length, withBook);
  }

  // One FEED_DIAG line per window: frames, ticks, ticks that carried a book, and the last decode error.
  // ticks > 0 with ticksWithBook = 0 means the feed is delivering prices but no depth.
  private noteFrame(ticks: number, withBook: number, decodeError?: string): void {
    const d = this.diag;
    const now = Date.now();
    if (d.windowStartMs === 0) d.windowStartMs = now;
    d.frames++;
    d.ticks += ticks;
    d.ticksWithBook += withBook;
    if (decodeError) {
      d.decodeErrors++;
      d.lastDecodeError = decodeError;
    }
    if (now - d.windowStartMs < FEED_DIAG_WINDOW_MS) return;
    const errorPart = d.lastDecodeError ? ` lastDecodeError="${d.lastDecodeError}"` : "";
    console.log(`FEED_DIAG window=${Math.round((now - d.windowStartMs) / 1000)}s frames=${d.frames} ticks=${d.ticks} ticksWithBook=${d.ticksWithBook} decodeErrors=${d.decodeErrors} status=${this.status}${errorPart}`);
    this.diag = { frames: 0, ticks: 0, ticksWithBook: 0, decodeErrors: 0, lastDecodeError: "", windowStartMs: now };
  }

  // Live mode only: retry the authorized socket on FEED_RETRY_LADDER_MS (5s, 15s, 30s, then 60s). Never simulates.
  private scheduleFeedRetry(reason: string): void {
    if (this.stopped || this.reconnectTimer) return;
    const step = Math.min(this.feedRetryAttempts, FEED_RETRY_LADDER_MS.length - 1);
    const delayMs = FEED_RETRY_LADDER_MS[step];
    this.feedRetryAttempts++;
    console.warn(`[UPSTOX-STREAM] ${reason}; retry ${this.feedRetryAttempts} in ${delayMs / 1000}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureStarted();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  /**
   * Starts high-frequency fallback tick simulation for offline & paper-trading modes.
   */
  public startSimulationFeed(): void {
    if (this.simulationTimer) return;
    this.status = "SIMULATION";

    // Base prices for simulated feed
    const basePrices: Record<string, number> = {
      "NSE_INDEX|Nifty 50": 24250.0,
      "NSE_INDEX|Nifty Bank": 51800.0,
    };

    this.simulationTimer = setInterval(() => {
      for (const [key, base] of Object.entries(basePrices)) {
        // Random micro tick between -0.05% and +0.05%
        const deltaPct = (Math.random() - 0.49) * 0.001;
        const newLtp = Math.round((base * (1 + deltaPct)) * 20) / 20; // 0.05 tick size
        basePrices[key] = newLtp;

        const spread = Math.round(newLtp * 0.0002 * 20) / 20;
        const bid = Math.round((newLtp - spread / 2) * 20) / 20;
        const ask = Math.round((newLtp + spread / 2) * 20) / 20;

        quoteManager.ingestTick({
          instrumentKey: key,
          symbol: key.includes("Bank") ? "BANKNIFTY" : "NIFTY",
          ltp: newLtp,
          ltt: Date.now() - Math.floor(Math.random() * 35), // 0-35ms simulated exchange latency
          bid,
          ask,
          volume: Math.floor(100000 + Math.random() * 5000),
          oi: Math.floor(500000 + Math.random() * 10000),
        });
      }
    }, this.options.simulationIntervalMs);
  }

  public stop(): void {
    this.stopped = true;
    if (this.simulationTimer) {
      clearInterval(this.simulationTimer);
      this.simulationTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.fastQuoteTimer) {
      clearTimeout(this.fastQuoteTimer);
      this.fastQuoteTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.status = "DISCONNECTED";
  }

  /**
   * Non-overlapping 8-second fast batch-quote ticker for live UI spot updates,
   * completely decoupled from heavy option-chain / candle / scanner recomputation.
   */
  private scheduleFastQuotePoll(): void {
    if (this.stopped || this.fastQuoteTimer) return;
    if (process.env.MARKET_DATA_PROVIDER !== "upstox") return;
    this.fastQuoteTimer = setTimeout(() => {
      this.fastQuoteTimer = null;
      void this.runFastQuoteTick().finally(() => {
        if (!this.stopped) this.scheduleFastQuotePoll();
      });
    }, 8_000);
    this.fastQuoteTimer.unref?.();
  }

  private async runFastQuoteTick(): Promise<void> {
    if (this.stopped || this.fastQuoteRunning) return;
    if (process.env.MARKET_DATA_PROVIDER !== "upstox") return;
    if (quoteManager.getSubscriberCount() === 0) return;

    const now = new Date();
    const eqOpen = marketStatus(now) === "OPEN";
    const mcxOpen = commodityMarketStatus(now) === "OPEN";
    if (!eqOpen && !mcxOpen) return;

    this.fastQuoteRunning = true;
    try {
      const token = await getAccessToken();
      if (!token) return;

      const entries: Array<{ key: string; symbol: string }> = [];
      for (const id of ALL_UNDERLYINGS) {
        if (isIndexId(id) && !eqOpen) continue;
        if (!isIndexId(id) && !mcxOpen) continue;
        const key = getActiveUnderlyingKey(id);
        const symbol = isIndexId(id) ? INSTRUMENTS[id].symbol : COMMODITIES[id].symbol;
        if (!key || key.endsWith("|GOLDM") || key.endsWith("|SILVERM")) continue;
        // Skip keys that received a fresh WebSocket tick within the last 6 seconds
        const existing = quoteManager.getQuote(key);
        if (existing && Date.now() - existing.updatedAt < 6_000) continue;
        entries.push({ key, symbol });
      }
      if (entries.length === 0) return;

      const url = `${UPSTOX_API_BASE}/v2/market-quote/quotes?instrument_key=${encodeURIComponent(entries.map((e) => e.key).join(","))}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
        cache: "no-store",
      });
      if (!res.ok) return;
      const body = (await res.json()) as { status?: string; data?: Record<string, Record<string, unknown>> };
      if (body?.status !== "success" || !body.data) return;

      for (const { key, symbol } of entries) {
        const raw = Object.entries(body.data).find(
          ([k, v]) => v?.instrument_token === key || k === key.replace("|", ":"),
        )?.[1];
        const ltp = typeof raw?.last_price === "number" && raw.last_price > 0 ? raw.last_price : null;
        if (ltp === null) continue;
        const rawLtt = Number(raw?.last_trade_time);
        // A quote without a valid exchange time is stored with ltt 0: it must not pass the freshness checks.
        const ltt = Number.isFinite(rawLtt) && rawLtt >= MIN_LTT_EPOCH_MS ? rawLtt : undefined;
        quoteManager.ingestTick({
          instrumentKey: key,
          symbol,
          ltp,
          ltt,
          volume: typeof raw?.volume === "number" ? raw.volume : null,
          oi: typeof raw?.oi === "number" ? raw.oi : null,
        });
      }
      if (this.status !== "STREAMING") this.status = "STREAMING";
    } catch {
      // Transient quote poll failures are non-fatal
    } finally {
      this.fastQuoteRunning = false;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureStarted();
    }, this.options.reconnectIntervalMs);
  }
}

// Global singleton instance
export const upstoxStreamClient = new UpstoxStreamClient();
