// Daily Telegram heartbeat: a 09:10 IST pre-market check (Upstox token and cloud persistence) and a 15:45 IST EOD summary.
// Pure logic with injected dependencies, so the window and idempotency rules are testable offline.
import { istMinutes, istToday, isTradingDay } from "../time.ts";
import { isUsableTokenStatus, RECONNECT_PATH } from "./upstoxTokenWarning.ts";
import { durableIo, type DurableIo } from "./durableState.ts";
import { breakerLine, grossToNetText, type HealthLine } from "../paperHealth.ts";

// Slot markers are also kept durably, so a redeploy inside a window does not send the same heartbeat twice.
export const HEARTBEAT_DURABLE = "heartbeat_markers";
const MARKER_KEEP_DAYS = 7;

async function durableHasMarker(marker: string, io: DurableIo = durableIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(HEARTBEAT_DURABLE);
  // Fail open: an unreadable store does not block a heartbeat; the in-memory marker still applies.
  if (!remote.ok) return false;
  return Boolean((remote.value as Record<string, string> | null)?.[marker]);
}

export async function persistHeartbeatMarker(marker: string, now = new Date(), io: DurableIo = durableIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(HEARTBEAT_DURABLE);
  if (!remote.ok) return false;
  const cutoff = now.getTime() - MARKER_KEEP_DAYS * 86_400_000;
  const kept: Record<string, string> = {};
  for (const [k, ts] of Object.entries((remote.value ?? {}) as Record<string, string>)) {
    if (Date.parse(ts) >= cutoff) kept[k] = ts;
  }
  kept[marker] = now.toISOString();
  return io.save(HEARTBEAT_DURABLE, kept);
}

// Boot-time restore: adds stored markers so this process does not resend a slot it already sent.
export async function hydrateHeartbeatMarkers(io: DurableIo = durableIo): Promise<number> {
  if (!io.enabled()) return 0;
  const remote = await io.load(HEARTBEAT_DURABLE);
  if (!remote.ok) return 0;
  let added = 0;
  for (const k of Object.keys((remote.value ?? {}) as Record<string, string>)) {
    if (!sentMarkers.has(k)) {
      sentMarkers.add(k);
      added++;
    }
  }
  return added;
}

export type HeartbeatSlot = "EARLY_TOKEN_CHECK" | "TOKEN_CHECK" | "DAILY_SUMMARY";

// 08:30 IST: early enough to log in before the 08:50 pre-market digest reads the VIX.
const EARLY_TOKEN_WINDOW: [number, number] = [8 * 60 + 30, 8 * 60 + 40]; // 08:30 to 08:39 IST
const TOKEN_WINDOW: [number, number] = [9 * 60 + 10, 9 * 60 + 20]; // 09:10 to 09:19 IST
const SUMMARY_WINDOW: [number, number] = [15 * 60 + 45, 15 * 60 + 50]; // 15:45 to 15:49 IST, after the 15:40 swing scan

// Returns the slot whose window contains `now` on an NSE trading day, else null.
export function heartbeatSlot(now: Date): HeartbeatSlot | null {
  if (!isTradingDay(istToday(now))) return null;
  const { minutes } = istMinutes(now);
  if (minutes >= EARLY_TOKEN_WINDOW[0] && minutes < EARLY_TOKEN_WINDOW[1]) return "EARLY_TOKEN_CHECK";
  if (minutes >= TOKEN_WINDOW[0] && minutes < TOKEN_WINDOW[1]) return "TOKEN_CHECK";
  if (minutes >= SUMMARY_WINDOW[0] && minutes < SUMMARY_WINDOW[1]) return "DAILY_SUMMARY";
  return null;
}

export interface ReadinessLine {
  strategy: string;
  completedTrades: number;
  wins: number;
  losses: number;
  netR: number;
  profitFactor: number | null;
  verdict: string;
}

export interface OpenSwingLine {
  symbol: string;
  entry: number;
  stop: number;
  target: number;
  status: string;
}

// Exec-V1 ledger money, from the same report /readiness and /paper-trading read.
export interface LedgerLine {
  closedTrades: number;
  winRate: number | null; // percent of closed trades with a positive net
  grossPnL: number;
  totalCosts: number;
  netPnL: number;
}

export interface BreakerState {
  scope: string; // "Exec-V1" or a lab profile id
  status: string;
  isTradeAllowed: boolean;
  activeReasons: string[];
}

export interface HeartbeatDeps {
  tokenStatus: () => Promise<string>;
  readiness: () => Promise<ReadinessLine[]>;
  openSwing: () => Promise<OpenSwingLine[]>;
  ledger: () => Promise<LedgerLine>;
  breakers: () => Promise<BreakerState[]>;
  persistence: () => HealthLine;
  send: (text: string) => Promise<{ success: boolean; error?: string }>;
  appBaseUrl?: string;
}

// Idempotency markers: one dispatch per slot per IST date. In memory only; a restart inside the window may re-send once.
const sentMarkers = new Set<string>();

export function resetHeartbeatMarkers(): void {
  sentMarkers.clear();
}

const healthIcon = (tone: HealthLine["tone"]) => (tone === "ok" ? "✅" : "⚠️");

// Sent at 08:30 only when the token cannot be used, so the operator can log in before the 08:50 digest.
export function buildEarlyTokenWarning(status: string, appBaseUrl?: string): string {
  const link = appBaseUrl ? `${appBaseUrl.replace(/\/+$/, "")}${RECONNECT_PATH}` : RECONNECT_PATH;
  return [
    `⚠️ <b>Upstox login needed · 08:30 IST</b>`,
    `<b>Token:</b> NOT VALID (status <code>${status}</code>)`,
    `Log in before <b>08:50</b> or the pre-market digest cannot read the India VIX and the scan starts blind.`,
    `🔗 Reconnect: ${link}`,
  ].join("\n");
}

// Sent every trading morning, whatever the state: it says whether the token and cloud persistence are usable today.
export function buildPreMarketCheck(status: string, persistence: HealthLine, appBaseUrl?: string): string {
  const link = appBaseUrl ? `${appBaseUrl.replace(/\/+$/, "")}${RECONNECT_PATH}` : RECONNECT_PATH;
  const usable = isUsableTokenStatus(status);
  const lines = [
    `🌅 <b>Pre-market check · 09:10 IST</b>`,
    usable
      ? `✅ <b>Upstox token:</b> VALID (status <code>${status}</code>)`
      : `⚠️ <b>Upstox token:</b> NOT VALID (status <code>${status}</code>)`,
  ];
  if (!usable) {
    lines.push(`The paper cycle cannot collect live data until you reconnect.`, `🔗 Reconnect: ${link}`);
  }
  lines.push(`${healthIcon(persistence.tone)} ${persistence.text}`);
  return lines.join("\n");
}

export function buildDailySummary(
  date: string,
  readiness: ReadinessLine[],
  openSwing: OpenSwingLine[],
  ops: { ledger: LedgerLine; breakers: BreakerState[]; persistence: HealthLine },
): string {
  const rows = readiness.map((r) => {
    const decided = r.wins + r.losses;
    const winRate = decided > 0 ? `${Math.round((r.wins / decided) * 100)}%` : "n/a";
    const pf = r.profitFactor === null ? "n/a" : r.profitFactor.toFixed(2);
    return `• <b>${r.strategy}</b>: ${r.completedTrades} closed, win rate ${winRate}, net costed ${r.netR.toFixed(2)}R, PF ${pf} (${r.verdict})`;
  });
  const swing =
    openSwing.length === 0
      ? ["• No open swing-v1 positions."]
      : openSwing.map((s) => `• ${s.symbol}: entry ₹${s.entry.toFixed(2)}, SL ₹${s.stop.toFixed(2)}, T ₹${s.target.toFixed(2)} (${s.status})`);
  const breakers = ops.breakers.map((b) => `• ${breakerLine(b, b.scope).text}`);
  const { ledger, persistence } = ops;
  return [
    `📊 <b>Daily paper summary · ${date}</b>`,
    `<i>Paper validation only. Not a trading instruction.</i>`,
    ``,
    `<b>Money (Exec-V1 ledger, after charges)</b>`,
    grossToNetText(ledger),
    `Resolved trades: ${ledger.closedTrades} · win rate ${ledger.winRate === null ? "n/a" : `${ledger.winRate}%`}`,
    ``,
    `<b>Circuit breakers</b>`,
    ...breakers,
    ``,
    `<b>Persistence</b>`,
    `${healthIcon(persistence.tone)} ${persistence.text}`,
    ``,
    `<b>Readiness (live-paper)</b>`,
    ...rows,
    ``,
    `<b>Open swing-v1 positions</b>`,
    ...swing,
  ].join("\n");
}

// Runs the slot's check once per IST date. Returns what happened, for logs and tests.
export async function runDailyHeartbeat(
  now: Date,
  deps: HeartbeatDeps,
): Promise<{ slot: HeartbeatSlot | null; sent: boolean; reason: string }> {
  const slot = heartbeatSlot(now);
  if (!slot) return { slot: null, sent: false, reason: "OUTSIDE_WINDOW" };

  const marker = `${slot}|${istToday(now)}`;
  const claimed = async () => {
    if (sentMarkers.has(marker) || (await durableHasMarker(marker))) return true;
    sentMarkers.add(marker);
    void persistHeartbeatMarker(marker, now).catch(() => false);
    return false;
  };

  // 08:30 is a warning, not a report: a usable token sends nothing and leaves the day unclaimed, so a token that
  // expires later in the window still gets one warning.
  if (slot === "EARLY_TOKEN_CHECK") {
    const status = await deps.tokenStatus();
    if (isUsableTokenStatus(status)) return { slot, sent: false, reason: "TOKEN_VALID_NO_WARNING" };
    if (await claimed()) return { slot, sent: false, reason: "ALREADY_SENT_TODAY" };
    const res = await deps.send(buildEarlyTokenWarning(status, deps.appBaseUrl));
    if (!res.success) {
      sentMarkers.delete(marker); // a failed send must not consume the day's one warning
      return { slot, sent: false, reason: `SEND_FAILED: ${res.error ?? "unknown"}` };
    }
    return { slot, sent: true, reason: "EARLY_WARNING_SENT" };
  }

  if (await claimed()) return { slot, sent: false, reason: "ALREADY_SENT_TODAY" };

  if (slot === "TOKEN_CHECK") {
    const status = await deps.tokenStatus();
    const res = await deps.send(buildPreMarketCheck(status, deps.persistence(), deps.appBaseUrl));
    if (!res.success) return { slot, sent: false, reason: `SEND_FAILED: ${res.error ?? "unknown"}` };
    return { slot, sent: true, reason: isUsableTokenStatus(status) ? "CHECK_SENT" : "REMINDER_SENT" };
  }

  const [readiness, openSwing, ledger, breakers] = await Promise.all([deps.readiness(), deps.openSwing(), deps.ledger(), deps.breakers()]);
  const text = buildDailySummary(istToday(now), readiness, openSwing, { ledger, breakers, persistence: deps.persistence() });
  const res = await deps.send(text);
  return { slot, sent: res.success, reason: res.success ? "SUMMARY_SENT" : `SEND_FAILED: ${res.error ?? "unknown"}` };
}
