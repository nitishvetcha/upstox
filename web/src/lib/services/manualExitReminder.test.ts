// Manual exit reminder: the 14:20 expiry slot, the 15:05 daily slot, dedup, and the empty-book case.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  alertKey, buildManualExitReminder, dueReminderSlot, positionsForSlot, runManualExitReminder,
  MANUAL_EXIT_TITLE, type OpenManualPosition,
} from "./manualExitReminder.ts";
import { clearAlertCache } from "./notificationService.ts";

// 2026-12-15 is a Tuesday and a trading day. 08:50 UTC = 14:20 IST, 09:35 UTC = 15:05 IST.
const DAY = "2026-12-15";
const at = (utc: string) => new Date(`${DAY}T${utc}:00.000Z`);
const EXPIRY_SLOT = at("08:50");
const DAILY_SLOT = at("09:35");

const expiring: OpenManualPosition = { underlying: "NIFTY", lane: "EXEC_V1", contract: "26000 CE", lots: 1, expiry: DAY };
const later: OpenManualPosition = { underlying: "BANKNIFTY", lane: "OPTION_RUNNER", contract: "58000 PE", lots: 1, expiry: "2026-12-22" };
const noExpiry: OpenManualPosition = { underlying: "FINNIFTY", lane: "EXEC_V1", contract: "24000 CE", lots: 2, expiry: null };

describe("dueReminderSlot", () => {
  it("fires EXPIRY at 14:20 IST only when a position expires today", () => {
    assert.equal(dueReminderSlot(EXPIRY_SLOT, [expiring]), "EXPIRY");
    assert.equal(dueReminderSlot(EXPIRY_SLOT, [later]), null, "nothing expires today, so 14:20 is silent");
    assert.equal(dueReminderSlot(EXPIRY_SLOT, []), null, "an empty book never reminds");
  });

  it("fires DAILY at 15:05 IST for positions that do not expire today", () => {
    assert.equal(dueReminderSlot(DAILY_SLOT, [later]), "DAILY");
    assert.equal(dueReminderSlot(DAILY_SLOT, [noExpiry]), "DAILY", "an unrecorded expiry still gets the 15:05 nudge");
    assert.equal(dueReminderSlot(DAILY_SLOT, [expiring]), null, "an expiring contract was handled at 14:20");
  });

  it("stays silent outside both windows", () => {
    for (const t of ["05:00", "08:35", "09:05", "09:55", "11:00"]) {
      assert.equal(dueReminderSlot(at(t), [expiring, later]), null, `${t} UTC must be silent`);
    }
    // The window is 10 minutes wide so a bot restart inside it still catches the slot.
    assert.equal(dueReminderSlot(at("08:59"), [expiring]), "EXPIRY");
    assert.equal(dueReminderSlot(at("09:00"), [expiring]), null, "14:30 IST is past the expiry window");
  });

  it("is silent on a non-trading day", () => {
    // 2026-12-13 is a Sunday.
    assert.equal(dueReminderSlot(new Date("2026-12-13T09:35:00.000Z"), [later]), null);
  });
});

describe("positionsForSlot", () => {
  it("splits the book so a mixed day gets both reminders, each listing only its own contracts", () => {
    const book = [expiring, later, noExpiry];
    assert.deepEqual(positionsForSlot(book, "EXPIRY", DAY).map((p) => p.underlying), ["NIFTY"]);
    assert.deepEqual(positionsForSlot(book, "DAILY", DAY).map((p) => p.underlying), ["BANKNIFTY", "FINNIFTY"]);
  });
});

describe("buildManualExitReminder", () => {
  it("carries the required headline, the slot time and every contract in the slot", () => {
    const text = buildManualExitReminder("EXPIRY", DAY, [expiring, later]);
    assert.ok(text.includes(MANUAL_EXIT_TITLE), "the exact headline must be present");
    assert.match(text, /⏰ MANUAL EXIT REMINDER · SQUARE OFF BEFORE AUTO-CLOSE/);
    assert.match(text, /14:20 IST · EXPIRY DAY/);
    assert.match(text, /NIFTY<\/b> 26000 CE · 1 lot · expiry 2026-12-15/);
    assert.ok(!text.includes("58000 PE"), "a contract from the other slot must not be listed");
    assert.match(text, /auto-squares off expiring positions/);
  });

  it("says 15:05 and names the close for the daily slot", () => {
    const text = buildManualExitReminder("DAILY", DAY, [later, noExpiry]);
    assert.match(text, /15:05 IST/);
    assert.match(text, /15:30 IST/);
    assert.match(text, /FINNIFTY<\/b> 24000 CE · 2 lots · expiry not recorded/);
    assert.match(text, /opportunity-journal/);
  });
});

describe("runManualExitReminder", () => {
  beforeEach(() => clearAlertCache());

  it("sends once per slot per day and never twice", async () => {
    const sent: string[] = [];
    const deps = { positions: () => [expiring], send: async (t: string) => { sent.push(t); return true; } };
    assert.deepEqual(await runManualExitReminder(EXPIRY_SLOT, deps), { sent: true, slot: "EXPIRY" });
    const again = await runManualExitReminder(at("08:52"), deps);
    assert.equal(again.sent, false);
    assert.equal(again.reason, "already sent");
    assert.equal(sent.length, 1);
  });

  it("sends both slots on a day holding an expiring and a non-expiring position", async () => {
    const sent: string[] = [];
    const deps = { positions: () => [expiring, later], send: async (t: string) => { sent.push(t); return true; } };
    assert.equal((await runManualExitReminder(EXPIRY_SLOT, deps)).slot, "EXPIRY");
    assert.equal((await runManualExitReminder(DAILY_SLOT, deps)).slot, "DAILY");
    assert.equal(sent.length, 2);
    assert.notEqual(alertKey(DAY, "EXPIRY"), alertKey(DAY, "DAILY"));
  });

  it("releases the dedup key when the send fails, so the next tick retries", async () => {
    let attempts = 0;
    const deps = { positions: () => [expiring], send: async () => { attempts++; return false; } };
    assert.equal((await runManualExitReminder(EXPIRY_SLOT, deps)).reason, "send failed");
    assert.equal((await runManualExitReminder(at("08:51"), deps)).reason, "send failed");
    assert.equal(attempts, 2, "a failed send must not consume the slot");
  });

  it("sends nothing when the journal cannot be read, and reports why", async () => {
    const deps = {
      positions: () => { throw new Error("journal unreadable"); },
      send: async () => { throw new Error("must not send"); },
    };
    const r = await runManualExitReminder(EXPIRY_SLOT, deps);
    assert.equal(r.sent, false);
    assert.match(r.reason!, /journal unreadable/);
  });
});
