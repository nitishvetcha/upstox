// The Exec-V1 entry status strip: EXTREME event risk pauses entries; otherwise an open exchange session allows them.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { NewsSentiment } from "../types.ts";
import { execGateStatus } from "./execGate.ts";

const news = (level: string, reason: string | null = null) =>
  ({ eventRisk: { level, status: level === "NONE" ? "NONE" : "DETECTED", reason, events: [] } }) as unknown as NewsSentiment;

const MCX_OPEN = new Date("2026-10-05T07:00:00Z"); // Mon 12:30 IST: MCX and NSE sessions are open
const CLOSED = new Date("2026-10-04T20:00:00Z"); // Mon 01:30 IST: before either session

test("entries are active in an open session, and the strip names the session and the event risk", () => {
  const g = execGateStatus(MCX_OPEN, [news("NONE"), news("HIGH")]);
  assert.equal(g.entries, "ACTIVE");
  assert.equal(g.eventRisk, "HIGH");
  assert.equal(g.line, "Exec-V1 entries: ACTIVE (EQUITY + MCX) · Event risk: HIGH");
});

test("after the equity close only MCX is named", () => {
  const evening = new Date("2026-10-05T14:30:00Z"); // Mon 20:00 IST: MCX open, NSE closed
  assert.equal(execGateStatus(evening, null).line, "Exec-V1 entries: ACTIVE (MCX) · Event risk: UNKNOWN");
});

test("EXTREME event risk pauses entries and the strip quotes the triggering headline", () => {
  const reason = 'Union Budget today: "Union Budget today lifts Nifty stocks"';
  const g = execGateStatus(MCX_OPEN, [news("NONE"), news("EXTREME", reason)]);
  assert.equal(g.entries, "PAUSED");
  assert.equal(g.line, `Exec-V1 entries: PAUSED (EXTREME event risk: ${reason}) · Event risk: EXTREME`);
});

test("no session open means idle, not active", () => {
  assert.equal(execGateStatus(CLOSED, [news("NONE")]).line, "Exec-V1 entries: IDLE (no exchange session open) · Event risk: NONE");
});

test("news that could not be loaded shows its event risk as unknown, and does not pause entries", () => {
  const g = execGateStatus(MCX_OPEN, null);
  assert.equal(g.entries, "ACTIVE");
  assert.equal(g.eventRisk, "UNKNOWN");
});
