import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  isGradeEligible,
  isUnderlyingAllowed,
  getNotificationConfig,
  notifyOpportunitySignal,
  notifyTradeExit,
  sendTestNotification,
  sendSwingPickAlert,
  sendDailyWrapHeartbeat,
  clearAlertCache,
  escapeTelegramHtml,
  splitTelegramText,
  rememberAlert,
  wasAlertRemembered,
  persistAlertKeys,
  hydrateAlertKeys,
  sendTelegramMessage,
  spreadTier,
  swingPostTax,
} from "./notificationService.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import type { DurableIo } from "./durableState.ts";

function createDummyOpportunity(overrides?: Partial<PaperOpportunity>): PaperOpportunity {
  return {
    id: "test-opp-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source: "LIVE",
    instrumentType: "OPTION",
    underlying: "NIFTY",
    symbol: null,
    instrumentKey: "NSE_INDEX|Nifty 50",
    optionType: "CE",
    strike: 24200,
    expiry: "2026-11-26",
    strategyType: "LONG_CALL",
    direction: "BULLISH",
    entry: 125,
    stop: 98,
    target1: 160,
    target2: 195,
    riskPerUnit: 27,
    rewardToTarget1: 35,
    rewardToTarget2: 70,
    rrTarget1: 1.3,
    rrTarget2: 2.6,
    spotAtEntry: 24150,
    iv: 14.5,
    delta: 0.48,
    oi: 45000,
    volume: 12000,
    spread: 0.8,
    atr: 110,
    score: 82,
    confidence: 75,
    grade: "A",
    signalAgreement: 4,
    regime: "LIVE",
    eventRisk: null,
    reasons: ["15m ORB Breakout", "RVOL 2.1x volume surge"],
    reasonCodes: ["ORB_BREAKOUT", "RVOL_HIGH"],
    strategyVersion: "20.2",
    status: "OPEN",
    openedAt: new Date().toISOString(),
    closedAt: null,
    exitPrice: null,
    exitReason: null,
    realizedPnl: null,
    realizedR: null,
    mfe: null,
    mae: null,
    mfeR: null,
    maeR: null,
    underlyingEntry: 24150,
    underlyingExit: null,
    underlyingMfe: null,
    underlyingMae: null,
    durationSeconds: null,
    events: [],
    ...overrides,
  };
}

describe("notificationService — Grade Threshold & Config", () => {
  beforeEach(() => {
    clearAlertCache();
  });

  it("isGradeEligible enforces strict grade hierarchy and mutes Grade C & REJECT", () => {
    // REJECT and C must always be muted
    assert.equal(isGradeEligible("REJECT", "B"), false);
    assert.equal(isGradeEligible("C", "B"), false);
    assert.equal(isGradeEligible("C", "A"), false);
    assert.equal(isGradeEligible("C", "A+"), false);

    // Min grade "A"
    assert.equal(isGradeEligible("A+", "A"), true);
    assert.equal(isGradeEligible("A", "A"), true);
    assert.equal(isGradeEligible("B", "A"), false);

    // Min grade "A+"
    assert.equal(isGradeEligible("A+", "A+"), true);
    assert.equal(isGradeEligible("A", "A+"), false);
    assert.equal(isGradeEligible("B", "A+"), false);

    // Min grade "B"
    assert.equal(isGradeEligible("A+", "B"), true);
    assert.equal(isGradeEligible("A", "B"), true);
    assert.equal(isGradeEligible("B", "B"), true);
  });

  it("getNotificationConfig returns defaults when environment variables are unset", () => {
    const originalEnv = { ...process.env };
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.DISCORD_WEBHOOK_URL;
    delete process.env.NOTIFICATION_ENABLED;
    delete process.env.NOTIFICATION_MIN_GRADE;

    const cfg = getNotificationConfig();
    assert.equal(cfg.minGrade, "A");
    assert.equal(cfg.telegramBotToken, undefined);
    assert.equal(cfg.discordWebhookUrl, undefined);

    process.env = originalEnv;
  });
});

describe("notificationService — Dispatch, Deduplication & Fail-Safe", () => {
  beforeEach(() => {
    clearAlertCache();
    process.env.NOTIFICATION_ENABLED = "true";
    process.env.NOTIFICATION_MIN_GRADE = "A";
  });

  afterEach(() => {
    delete process.env.NOTIFICATION_ENABLED;
    delete process.env.NOTIFICATION_MIN_GRADE;
  });

  it("notifyOpportunitySignal suppresses candidates failing the min grade threshold", async () => {
    const oppGradeB = createDummyOpportunity({ grade: "B" });
    const res = await notifyOpportunitySignal(oppGradeB, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(res.alerted, false);
    assert.ok(res.reason?.includes("below min"));
  });

  it("notifyOpportunitySignal dedupes strictly by pick id, with no global time throttle", async () => {
    const opp = createDummyOpportunity({ grade: "A+", id: "dedup-pick-1" });
    await notifyOpportunitySignal(opp, { verifiedChain: true, signalAt: new Date().toISOString() });
    // Same pick id: suppressed as already alerted
    const res2 = await notifyOpportunitySignal(opp, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(res2.alerted, false);
    assert.equal(res2.reason, "Already alerted for this pick");
    // A different pick on the same contract is not blocked by a time window
    const other = createDummyOpportunity({ grade: "A+", id: "dedup-pick-2" });
    const res3 = await notifyOpportunitySignal(other, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.notEqual(res3.reason, "Already alerted for this pick");
  });

  it("notifyTradeExit deduplicates identical exit events", async () => {
    const opp = createDummyOpportunity({ id: "trade-exit-test", status: "TARGET1_HIT", exitPrice: 160 });
    await notifyTradeExit(opp, "TARGET1_HIT", 35, 1.3);
    const res2 = await notifyTradeExit(opp, "TARGET1_HIT", 35, 1.3);
    assert.equal(res2.alerted, false);
    assert.equal(res2.reason, "Already alerted exit");
  });

  it("sendTestNotification safely reports unconfigured status without throwing", async () => {
    const res = await sendTestNotification();
    assert.ok("telegram" in res);
    assert.ok("discord" in res);
    assert.equal(typeof res.telegram.configured, "boolean");
    assert.equal(typeof res.discord.configured, "boolean");
  });

  it("handles multiple comma-separated Telegram chat IDs safely", async () => {
    const res = await sendTestNotification({
      telegramBotToken: "mock_token",
      telegramChatId: "1008179235, 1470303763",
    });
    assert.equal(res.telegram.configured, true);
  });

  it("isUnderlyingAllowed correctly filters assets while preventing naive substring matches", () => {
    // Default NIFTY only
    assert.equal(isUnderlyingAllowed("NIFTY", ["NIFTY"]), true);
    assert.equal(isUnderlyingAllowed("NIFTY 50", ["NIFTY"]), true);
    // BANKNIFTY must NOT match NIFTY
    assert.equal(isUnderlyingAllowed("BANKNIFTY", ["NIFTY"]), false);
    assert.equal(isUnderlyingAllowed("NIFTY BANK", ["NIFTY"]), false);

    // MCX alias
    assert.equal(isUnderlyingAllowed("CRUDEOIL", ["NIFTY", "MCX"]), true);
    assert.equal(isUnderlyingAllowed("NATURALGAS", ["NIFTY", "MCX"]), true);
    assert.equal(isUnderlyingAllowed("BANKNIFTY", ["NIFTY", "MCX"]), false);

    // Wildcard
    assert.equal(isUnderlyingAllowed("BANKNIFTY", ["*"]), true);
  });

  it("suppresses BANKNIFTY alerts when only NIFTY is allowed", async () => {
    process.env.NOTIFICATION_ALLOWED_UNDERLYINGS = "NIFTY"; // explicit allowlist overrides the all-instrument default
    const bankOpp = createDummyOpportunity({ underlying: "BANKNIFTY", grade: "A" });
    const res = await notifyOpportunitySignal(bankOpp, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(res.alerted, false);
    assert.ok(res.reason?.includes("not in allowed list"));
  });

  it("formats Grade A alert with exact IST Theta Stop wall-clock timestamp", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "mock_bot_token";
    process.env.TELEGRAM_CHAT_ID = "123456";

    let sentBody = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as Response;
    }) as typeof fetch;

    try {
      const opp = createDummyOpportunity({ grade: "A" });
      const res = await notifyOpportunitySignal(opp, { verifiedChain: true, lotSize: 75, signalAt: new Date().toISOString() });
      assert.equal(res.telegram, true);
      // Green/blue A on the real-money lane carries the guarded label, never the paper one.
      assert.ok(sentBody.includes("[GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]"));
      assert.ok(!sentBody.includes("PAPER VALIDATION"));
      assert.ok(sentBody.includes("45m Theta Stop:</b> Exit by"));
      assert.ok(sentBody.includes("IST if T1 not reached"));
      // Lane, max entry, post-tax nets for one lot, spread band and quote age.
      assert.ok(sentBody.includes("<b>Lane:</b> Exec-V1"));
      assert.ok(sentBody.includes("<b>Max entry (do not chase):</b> ₹"));
      assert.match(sentBody, /Net ₹ at Target 1:<\/b> \+₹[\d,]+ <i>\(after 2026 charges\)<\/i>/);
      assert.match(sentBody, /Net ₹ at Stop:<\/b> −₹[\d,]+ <i>\(after 2026 charges\)<\/i>/);
      assert.ok(sentBody.includes("Spread:</b> Tight ≤ 2%"), "spread 0.8% is the tight band");
      assert.match(sentBody, /Quote:<\/b> Live: \d+s ago/);
      assert.ok(!sentBody.includes("Risk per lot"), "the pre-cost risk line is gone");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CHAT_ID;
    }
  });

  it("the Telegram signal sizes SENSEX at 20 with no provider lot, and at the provider's lot when given", async () => {
    clearAlertCache();
    process.env.NOTIFICATION_ENABLED = "true";
    process.env.NOTIFICATION_MIN_GRADE = "A";
    process.env.NOTIFICATION_ALLOWED_UNDERLYINGS = "NIFTY,SENSEX";
    process.env.TELEGRAM_BOT_TOKEN = "mock_bot_token";
    process.env.TELEGRAM_CHAT_ID = "123456";
    let sentBody = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as Response;
    }) as typeof fetch;
    try {
      const opp = createDummyOpportunity({ id: "sensex-lot-1", grade: "A", underlying: "SENSEX" });
      await notifyOpportunitySignal(opp, { verifiedChain: true, signalAt: new Date().toISOString() });
      assert.ok(sentBody.includes("1 lot = 20 qty"), "no provider lot: the shared table's SENSEX 20");
      assert.ok(!sentBody.includes("1 lot = 25 qty"), "never the 25 that the table no longer uses in 2026");
      clearAlertCache();
      await notifyOpportunitySignal(createDummyOpportunity({ id: "sensex-lot-2", grade: "A", underlying: "SENSEX" }), { verifiedChain: true, lotSize: 25, signalAt: new Date().toISOString() });
      assert.ok(sentBody.includes("1 lot = 25 qty"), "a positive provider lot wins");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.NOTIFICATION_ENABLED;
      delete process.env.NOTIFICATION_MIN_GRADE;
      delete process.env.NOTIFICATION_ALLOWED_UNDERLYINGS;
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CHAT_ID;
    }
  });

  it("prefixes sendSwingPickAlert as research only, with post-tax nets, quote status and the gap guard", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "mock_bot_token";
    process.env.TELEGRAM_CHAT_ID = "123456";

    let sentBody = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as Response;
    }) as typeof fetch;

    try {
      const res = await sendSwingPickAlert({
        symbol: "TATAMOTORS",
        setupType: "BREAKOUT",
        signalDate: "2026-11-26",
        referenceEntry: 850,
        qty: 11,
        stopLoss: 820,
        stopPct: 3.53,
        target: 925,
        breakevenTrigger: 895,
        maxExitDate: "2026-12-17",
        rsVsNiftyPct: 4.2,
        volumeRatio: 1.8,
        quoteStatus: "LIVE",
        priceGapGuard: "PASS",
      });
      assert.equal(res.ok, true);
      assert.ok(sentBody.includes("[RESEARCH ONLY · 2021–2026 PF 0.58 — DO NOT TRADE LIVE]"));
      assert.ok(!sentBody.includes("ACTIONABLE"), "a research pick never reads as actionable");
      assert.match(sentBody, /Net ₹ at Target:<\/b> \+₹[\d,]+/);
      assert.match(sentBody, /Net ₹ at Stop:<\/b> −₹[\d,]+/);
      assert.ok(sentBody.includes("Quote:</b> LIVE | <b>Price-gap guard:</b> PASS"));
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CHAT_ID;
    }
  });

  it("formats sendDailyWrapHeartbeat with NO_SETUP status", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "mock_bot_token";
    process.env.TELEGRAM_CHAT_ID = "123456";

    let sentBody = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as Response;
    }) as typeof fetch;

    try {
      const res = await sendDailyWrapHeartbeat({
        dateIst: "26 Nov",
        swingStatus: "NO_SETUP",
        paperOptionsCount: 3,
      });
      assert.equal(res.ok, true);
      assert.ok(sentBody.includes("Daily Wrap (26 Nov IST)"));
      assert.ok(sentBody.includes("Swing-V1: NO_SETUP"));
      assert.ok(sentBody.includes("Options Paper Trades Today: 3"));
      assert.ok(!sentBody.includes("Bot Healthy"), "the wrap does not claim a runner status it did not check");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CHAT_ID;
    }
  });
});

// Formatting, delivery failures and restart dedupe. The Bot API is stubbed: every post is recorded, nothing leaves the test.
describe("notificationService — formatting, delivery retries and restart dedupe", () => {
  const realFetch = globalThis.fetch;
  const originalEnv = { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, db: process.env.DATABASE_URL };
  let posts: Array<Record<string, unknown>> = [];
  let respond: (call: number) => Response = () => new Response("{}", { status: 200 });
  let throwWith: Error | null = null;

  beforeEach(() => {
    clearAlertCache();
    posts = [];
    throwWith = null;
    respond = () => new Response("{}", { status: 200 });
    process.env.NOTIFICATION_ENABLED = "true";
    process.env.NOTIFICATION_MIN_GRADE = "A";
    process.env.TELEGRAM_BOT_TOKEN = "123:TEST_TOKEN";
    process.env.TELEGRAM_CHAT_ID = "42";
    delete process.env.DISCORD_WEBHOOK_URL;
    delete process.env.DATABASE_URL; // no durable store here: persistence is a no-op
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      if (throwWith) throw throwWith;
      posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return respond(posts.length);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.NOTIFICATION_ENABLED;
    delete process.env.NOTIFICATION_MIN_GRADE;
    for (const [name, value] of [["TELEGRAM_BOT_TOKEN", originalEnv.token], ["TELEGRAM_CHAT_ID", originalEnv.chat], ["DATABASE_URL", originalEnv.db]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // An in-memory durable store standing in for the database.
  function memoryIo(store: Map<string, unknown>): DurableIo {
    return {
      enabled: () => true,
      load: async (name) => ({ ok: true, value: store.get(name) ?? null }),
      save: async (name, value) => {
        store.set(name, value);
        return true;
      },
    };
  }

  it("escapes HTML-significant characters in the reasons, so Telegram accepts the alert", async () => {
    const res = await notifyOpportunitySignal(
      createDummyOpportunity({ id: "fmt-1", grade: "A+", reasons: ["IV < 20th pct & OI rising", "RVOL > 2x"] }),
      { verifiedChain: true, signalAt: new Date().toISOString() },
    );
    assert.equal(res.telegram, true, res.error);
    const text = String(posts[0]!.text);
    assert.match(text, /IV &lt; 20th pct &amp; OI rising/);
    assert.match(text, /RVOL &gt; 2x/);
    assert.doesNotMatch(text, /&(?!amp;|lt;|gt;|#\d+;)/, "every ampersand is an entity");
    assert.match(text, /<b>/, "our own tags are untouched");
  });

  it("an exit alert escapes its outcome text for Telegram", async () => {
    const res = await notifyTradeExit(createDummyOpportunity({ id: "exit-esc-1" }), "STOP <LOSS> & gap", -20, -1);
    assert.equal(res.telegram, true, res.error);
    assert.match(String(posts[0]!.text), /Outcome:<\/b> STOP &lt;LOSS&gt; &amp; gap/);
  });

  it("a configured channel that fails releases the pick, so the next scan retries it", async () => {
    respond = () => new Response("{}", { status: 400 });
    const pick = createDummyOpportunity({ id: "retry-1", grade: "A+" });
    const first = await notifyOpportunitySignal(pick, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(first.alerted, false);
    assert.equal(wasAlertRemembered("PICK|retry-1"), false, "a failed send must not block the pick");
    respond = () => new Response("{}", { status: 200 });
    const second = await notifyOpportunitySignal(pick, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(second.alerted, true);
    assert.equal(wasAlertRemembered("PICK|retry-1"), true);
  });

  it("a delivered pick stays claimed, so a repeat scan sends nothing", async () => {
    const pick = createDummyOpportunity({ id: "claim-1", grade: "A+" });
    assert.equal((await notifyOpportunitySignal(pick, { verifiedChain: true, signalAt: new Date().toISOString() })).alerted, true);
    const again = await notifyOpportunitySignal(pick, { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(again.reason, "Already alerted for this pick");
    assert.equal(posts.length, 1);
  });

  it("a 429 from Telegram waits as instructed and retries once", async () => {
    respond = (call) =>
      call === 1
        ? new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0 } }), { status: 429 })
        : new Response("{}", { status: 200 });
    const res = await sendTelegramMessage("hello");
    assert.equal(res.success, true);
    assert.equal(posts.length, 2, "one retry after the rate-limit answer");
  });

  it("a second 429 gives up with its error: no endless retry", async () => {
    respond = () => new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0 } }), { status: 429 });
    const res = await sendTelegramMessage("hello");
    assert.equal(res.success, false);
    assert.match(res.error ?? "", /^Chat 42: 429/);
    assert.equal(posts.length, 2);
  });

  it("a message over the 4096-character limit is sent as parts that each fit, in order", async () => {
    const text = Array.from({ length: 12 }, (_, i) => `line ${i} ${"x".repeat(999)}`).join("\n");
    const res = await sendTelegramMessage(text);
    assert.equal(res.success, true);
    assert.ok(posts.length >= 3);
    for (const p of posts) assert.ok(String(p.text).length <= 4096);
    assert.equal(posts.map((p) => String(p.text)).join("\n"), text, "no line is lost or reordered");
  });

  it("splitTelegramText cuts a single oversize line into exact pieces", () => {
    const line = "y".repeat(9000);
    const parts = splitTelegramText(line, 4000);
    assert.deepEqual(parts.map((p) => p.length), [4000, 4000, 1000]);
    assert.equal(parts.join(""), line);
  });

  it("escapeTelegramHtml escapes ampersands before angle brackets, so no entity is double-escaped", () => {
    assert.equal(escapeTelegramHtml("a & b < c > d"), "a &amp; b &lt; c &gt; d");
  });

  it("the bot token never appears in a returned error", async () => {
    throwWith = new Error("request to https://api.telegram.org/bot123:TEST_TOKEN/sendMessage failed");
    const res = await sendTelegramMessage("hello");
    assert.equal(res.success, false);
    assert.doesNotMatch(res.error ?? "", /TEST_TOKEN/);
    assert.match(res.error ?? "", /\[token\]/);
  });

  it("a pick claimed before a restart still suppresses its alert after the restart", async () => {
    const store = new Map<string, unknown>();
    rememberAlert("PICK|restart-1", Date.now());
    assert.equal(await persistAlertKeys(memoryIo(store)), true);
    clearAlertCache(); // the process restarts: the in-memory cache is empty
    assert.equal(wasAlertRemembered("PICK|restart-1"), false);
    assert.equal(await hydrateAlertKeys(memoryIo(store)), 1);
    const res = await notifyOpportunitySignal(createDummyOpportunity({ id: "restart-1", grade: "A+" }), { verifiedChain: true, signalAt: new Date().toISOString() });
    assert.equal(res.reason, "Already alerted for this pick");
    assert.equal(posts.length, 0, "nothing is resent after the restart");
  });

  it("keys older than 24 hours are not restored after a restart", async () => {
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    const store = new Map<string, unknown>([["telegram_alert_keys", { "PICK|old": stale }]]);
    assert.equal(await hydrateAlertKeys(memoryIo(store)), 0);
    assert.equal(wasAlertRemembered("PICK|old"), false);
  });
});

describe("Telegram formatters: gates, lanes and claim release", () => {
  beforeEach(() => {
    clearAlertCache();
    process.env.NOTIFICATION_ENABLED = "true";
    process.env.NOTIFICATION_MIN_GRADE = "A";
    process.env.NOTIFICATION_ALLOWED_UNDERLYINGS = "NIFTY,SENSEX";
    process.env.TELEGRAM_BOT_TOKEN = "mock_bot_token";
    process.env.TELEGRAM_CHAT_ID = "123456";
  });

  afterEach(() => {
    delete process.env.NOTIFICATION_ENABLED;
    delete process.env.NOTIFICATION_MIN_GRADE;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
  });

  // Records every Telegram request body and answers with ok or a failure.
  function captureFetch(ok = true) {
    const bodies: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return { ok, status: ok ? 200 : 500, json: async () => ({ ok }), text: async () => "refused" } as Response;
    }) as typeof fetch;
    return { bodies, restore: () => { globalThis.fetch = original; } };
  }

  it("never alerts an option chain that did not pass the verified-chain check", async () => {
    const cap = captureFetch();
    try {
      const res = await notifyOpportunitySignal(createDummyOpportunity({ grade: "A+" }));
      assert.equal(res.alerted, false);
      assert.match(res.reason ?? "", /not verified/);
      assert.equal(cap.bodies.length, 0);
    } finally {
      cap.restore();
    }
  });

  it("never alerts a disabled lab lane", async () => {
    const cap = captureFetch();
    try {
      const res = await notifyOpportunitySignal(createDummyOpportunity({ grade: "A+" }), { verifiedChain: true, signalAt: new Date().toISOString(), labProfile: "lab-scalp-2m" });
      assert.equal(res.alerted, false);
      assert.match(res.reason ?? "", /disabled or unknown/);
      assert.equal(cap.bodies.length, 0);
    } finally {
      cap.restore();
    }
  });

  it("names a live lab lane in the alert", async () => {
    const cap = captureFetch();
    try {
      await notifyOpportunitySignal(createDummyOpportunity({ grade: "A+" }), { verifiedChain: true, signalAt: new Date().toISOString(), labProfile: "lab-candle-5m", lotSize: 75 });
      assert.ok(cap.bodies[0].includes("<b>Lane:</b> lab-candle-5m"));
      assert.ok(cap.bodies[0].includes("[PAPER VALIDATION — DO NOT TRADE LIVE]"), "paper lab lane keeps the paper header");
    } finally {
      cap.restore();
    }
  });

  it("releases the swing claim when Telegram refuses, so the 15:45 backup can deliver the pick, then never twice", async () => {
    const pick = {
      symbol: "RETRYCO", setupType: "BREAKOUT" as const, signalDate: "2026-11-27", referenceEntry: 100, qty: 100,
      stopLoss: 95, stopPct: 5, target: 110, breakevenTrigger: 105, maxExitDate: "2026-12-18", rsVsNiftyPct: 2, volumeRatio: 1.4,
    };
    const refused = captureFetch(false);
    try {
      assert.equal((await sendSwingPickAlert(pick)).ok, false);
    } finally {
      refused.restore();
    }
    const accepted = captureFetch(true);
    try {
      assert.equal((await sendSwingPickAlert(pick)).ok, true, "the failed claim was released");
      assert.equal((await sendSwingPickAlert(pick)).error, "Already alerted for this pick", "a delivered pick is not sent twice");
      assert.equal(accepted.bodies.length, 1);
    } finally {
      accepted.restore();
    }
  });

  it("blocks a swing pick whose price-gap guard FAILED, and does not claim its key", async () => {
    const pick = {
      symbol: "GAPCO", setupType: "BREAKOUT" as const, signalDate: "2026-11-27", referenceEntry: 100, qty: 100,
      stopLoss: 95, stopPct: 5, target: 110, breakevenTrigger: 105, maxExitDate: "2026-12-18", rsVsNiftyPct: 2, volumeRatio: 1.4,
      priceGapGuard: "FAILED" as const,
    };
    const cap = captureFetch(true);
    try {
      const res = await sendSwingPickAlert(pick);
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /price-gap guard FAILED/);
      assert.equal(cap.bodies.length, 0, "nothing is sent, not even a labelled FAILED alert");
      assert.equal((await sendSwingPickAlert({ ...pick, priceGapGuard: "PASS" })).ok, true, "a clean pick on the same key still goes out");
    } finally {
      cap.restore();
    }
  });

  it("spreadTier bands the bid-ask spread and says so when it is unknown", () => {
    assert.equal(spreadTier(0.8), "Tight ≤ 2%");
    assert.equal(spreadTier(2), "Tight ≤ 2%");
    assert.equal(spreadTier(3.5), "Moderate 2–5%");
    assert.match(spreadTier(7.25), /^Wide > 5%/);
    assert.equal(spreadTier(null), "UNAVAILABLE");
  });

  it("swingPostTax nets the delivery charges against the target and the stop", () => {
    const { netAtTarget, netAtStop } = swingPostTax({ entry: 850, stop: 820, target: 925, qty: 11 });
    assert.ok(netAtTarget > 0 && netAtTarget < 75 * 11, "net is the gross move less charges");
    assert.ok(netAtStop < -30 * 11, "a stop costs more than the gross move");
  });
});
