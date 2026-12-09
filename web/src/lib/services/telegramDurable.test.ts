import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { durableIo, type DurableIo } from "./durableState.ts";
import { ALERT_KEYS_DURABLE, hydrateAlertKeys, persistAlertKeys, rememberAlert, wasAlertRemembered } from "./notificationService.ts";
import { HEARTBEAT_DURABLE, hydrateHeartbeatMarkers, persistHeartbeatMarker, runDailyHeartbeat, type HeartbeatDeps } from "./dailyHeartbeat.ts";

function store(rows: Record<string, unknown> | "unreadable") {
  const state = { rows: rows === "unreadable" ? null : { ...rows } as Record<string, unknown> };
  const io: DurableIo = {
    enabled: () => true,
    load: async (n) => (state.rows === null ? { ok: false } : { ok: true, value: state.rows![n] ?? null }),
    save: async (n, v) => { if (state.rows) state.rows[n] = v; return true; },
  };
  return { io, state };
}

const saved = { enabled: durableIo.enabled, load: durableIo.load, save: durableIo.save };
afterEach(() => Object.assign(durableIo, saved));

describe("Telegram alert dedup keys: durable copy, fail open", () => {
  it("a key stored before a restart is known after hydration, so it is not re-alerted", async () => {
    const now = Date.now();
    const s = store({ [ALERT_KEYS_DURABLE]: { "PICK|restart-test": now - 60_000 } });
    assert.equal(wasAlertRemembered("PICK|restart-test"), false);
    assert.equal(await hydrateAlertKeys(s.io, now), 1);
    assert.equal(wasAlertRemembered("PICK|restart-test"), true);
  });

  it("drops keys older than 24 hours on both hydrate and persist", async () => {
    const now = Date.now();
    const s = store({ [ALERT_KEYS_DURABLE]: { "PICK|stale": now - 25 * 3_600_000 } });
    assert.equal(await hydrateAlertKeys(s.io, now), 0);
    rememberAlert("PICK|fresh-persist", now);
    await persistAlertKeys(s.io, now);
    const keys = Object.keys(s.state.rows![ALERT_KEYS_DURABLE] as object);
    assert.ok(keys.includes("PICK|fresh-persist"));
    assert.ok(!keys.includes("PICK|stale"));
  });

  it("an unreadable store adds nothing and never blocks the in-memory cache", async () => {
    const s = store("unreadable");
    assert.equal(await hydrateAlertKeys(s.io), 0);
    assert.equal(await persistAlertKeys(s.io), false);
    rememberAlert("PICK|still-works", Date.now());
    assert.equal(wasAlertRemembered("PICK|still-works"), true);
  });
});

describe("heartbeat slot markers: durable, fail open", () => {
  const deps = (): HeartbeatDeps => ({
    tokenStatus: async () => "CONFIGURED_UNVERIFIED",
    readiness: async () => [],
    openSwing: async () => [],
    ledger: async () => ({ closedTrades: 0, winRate: null, grossPnL: 0, totalCosts: 0, netPnL: 0 }),
    breakers: async () => [],
    persistence: () => ({ tone: "ok", text: "Cloud persistence on" }),
    send: async () => ({ success: true }),
  });
  // 2099 dates keep these markers apart from any real run in the same process.
  const at1540 = new Date("2099-01-05T10:17:00.000Z"); // 15:47 IST, Monday: inside the 15:45 summary window

  it("a slot recorded durably is not sent again after a restart", async () => {
    const s = store({ [HEARTBEAT_DURABLE]: { "DAILY_SUMMARY|2099-01-05": new Date().toISOString() } });
    Object.assign(durableIo, s.io);
    let sends = 0;
    const r = await runDailyHeartbeat(at1540, { ...deps(), send: async () => { sends++; return { success: true }; } });
    assert.equal(r.reason, "ALREADY_SENT_TODAY");
    assert.equal(sends, 0);
  });

  it("an unreadable store does not block the heartbeat", async () => {
    Object.assign(durableIo, store("unreadable").io);
    const r = await runDailyHeartbeat(new Date("2099-01-06T10:17:00.000Z"), deps());
    assert.equal(r.reason, "SUMMARY_SENT");
  });

  it("persists the marker and prunes markers older than a week", async () => {
    const now = new Date("2099-02-01T10:00:00.000Z");
    const s = store({ [HEARTBEAT_DURABLE]: { "OLD|2099-01-01": "2099-01-01T10:00:00.000Z" } });
    assert.equal(await persistHeartbeatMarker("DAILY_SUMMARY|2099-02-01", now, s.io), true);
    const kept = Object.keys(s.state.rows![HEARTBEAT_DURABLE] as object);
    assert.deepEqual(kept, ["DAILY_SUMMARY|2099-02-01"]);
  });

  it("hydrates stored markers into this process", async () => {
    const s = store({ [HEARTBEAT_DURABLE]: { "TOKEN_CHECK|2099-03-01": new Date().toISOString() } });
    assert.equal(await hydrateHeartbeatMarkers(s.io), 1);
  });
});
