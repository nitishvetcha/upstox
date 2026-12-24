// Telegram messages for paper trades on the exec-v1.2 readiness ledger: entry, exit and the daily EOD summary.
// Rules: an entry or exit alert without a trade_id throws and is not sent. Display fields with no value render "n/a"
// (the alert is the audit trail, so a partial alert beats none). One message per event; the EOD goes out once, in the
// 15:32–16:00 IST window, and is skipped on a zero-trade day.
import { istMinutes } from "../time.ts";
import { PAPER_LINE, type ActionVerdict } from "../recommendations/actionVerdict.ts";
import { LANE_GUIDE } from "../recommendations/exitRule.ts";
import { rationaleLine } from "../recommendations/rationale.ts";

export const EOD_WINDOW_START_MIN = 15 * 60 + 32;
export const EOD_WINDOW_END_MIN = 16 * 60;

const na = (x: unknown): boolean => x === null || x === undefined || (typeof x === "number" && !Number.isFinite(x));
const num = (x: number | null | undefined, digits = 2): string => (na(x) ? "n/a" : (x as number).toFixed(digits));
const signedR = (x: number | null | undefined): string => (na(x) ? "n/a" : `${(x as number) >= 0 ? "+" : ""}${(x as number).toFixed(2)}`);
const rupee = (x: number | null | undefined): string => (na(x) ? "n/a" : `₹${(x as number).toFixed(2)}`);
const signedRupee = (x: number | null | undefined): string => (na(x) ? "n/a" : `${(x as number) >= 0 ? "+" : "-"}₹${Math.abs(x as number).toFixed(2)}`);
const text = (x: string | null | undefined): string => (x === null || x === undefined || x === "" ? "n/a" : x);

function requireTradeId(tradeId: string | null | undefined, kind: string): string {
  if (!tradeId) throw new Error(`${kind} alert has no trade_id: not sent`);
  return tradeId;
}

export interface LabEntryAlert {
  tradeId: string | null | undefined;
  lane: string;
  symbol: string;
  strike: number | null;
  optionType: "CE" | "PE" | null;
  expiry: string | null;
  side: "BUY" | "SELL";
  qty: number | null;
  lots: number | null;
  entryPrice: number | null;
  fillSide: "ask" | "bid";
  spreadPct: number | null;
  quoteAgeS: number | null;
  premiumStop: number | null;
  premiumStopPct: number | null;
  underlyingLevel: number | null;
  t1: number | null;
  t1R: number | null;
  t2: number | null;
  t2R: number | null;
  beFloor: number | null;
  setupReason: string | null;
  rvol: number | null;
  grade: string | null; // conviction A+ | A | B | C
  fillGrade: "Prime" | "Standard" | "Rejected" | null;
  maxEntry: number | null; // the ceiling: do not pay above it
  ltp: number | null; // LTP the fill was taken from
  capital1Lot: number | null; // entry × 1 lot
  netT1: number | null; // post-charges rupees at T1 for one lot
  netRr?: number | null; // post-tax net R:R to T1; missing reads n/a on the rationale line
  dte?: number | null; // trading days to expiry; missing reads n/a
  verdict?: ActionVerdict | null; // first line of the alert; missing means paper-only
  riskLine?: string | null; // one lot's cost and loss at the stop, with the per-trade limit warning
}

export function renderEntryAlert(a: LabEntryAlert): string {
  const id = requireTradeId(a.tradeId, "entry");
  return [
    a.verdict?.headline ?? PAPER_LINE,
    `${LANE_GUIDE.EXEC_V1.tag} · ENTRY`,
    `Lane: ${a.lane} | ${a.verdict?.sendTelegram ? "Guarded 1-lot calibration · manual Upstox only" : "Paper"}`,
    `Instrument: ${a.symbol} ${text(a.strike === null ? null : String(a.strike))} ${text(a.optionType)} (${text(a.expiry)})`,
    `Grade: ${text(a.grade)} | Fill: ${text(a.fillGrade?.toUpperCase() ?? null)}`,
    `Spread: ${num(a.spreadPct)}% | Quote age: ${num(a.quoteAgeS, 1)}s`,
    `Max entry: ${rupee(a.maxEntry)} | Live LTP: ${rupee(a.ltp)}`,
    `Side: ${a.side} | Qty: ${text(a.qty === null ? null : String(a.qty))} (${text(a.lots === null ? null : String(a.lots))} lot)`,
    `Entry: ${rupee(a.entryPrice)} | Simulated fill (${a.fillSide}-side depth)`,
    `Stop: ${rupee(a.premiumStop)} (${num(a.premiumStopPct)}% premium | underlying invalidation @ ${num(a.underlyingLevel)})`,
    `T1: ${rupee(a.t1)} (${signedR(a.t1R)}R) | T2: ${rupee(a.t2)} (${signedR(a.t2R)}R)`,
    `1-lot capital: ${rupee(a.capital1Lot)} | Net T1: ${signedRupee(a.netT1)}`,
    ...(a.riskLine ? [a.riskLine] : []),
    `Net BE floor activates at: ${rupee(a.beFloor)} (+0.6R net)`,
    "Charges deducted: STT 0.15% sell + brokerage + GST + stamp",
    `Exit rule: ${LANE_GUIDE.EXEC_V1.exit}`,
    `Reason: ${text(a.setupReason)} | RVOL ${num(a.rvol, 1)}×`,
    rationaleLine({
      conviction: a.grade,
      fill: a.fillGrade,
      spreadPct: a.spreadPct,
      quoteAgeMs: a.quoteAgeS === null ? null : a.quoteAgeS * 1000,
      netRr: a.netRr ?? null,
      dte: a.dte ?? null,
      rvol: a.rvol,
      trendAligned: null,
    }),
    `Trade ID: ${id}`,
  ].join("\n");
}

export interface LabExitAlert {
  tradeId: string | null | undefined;
  contract: string;
  exitReason: string;
  exitPrice: number | null;
  peakR: number | null;
  realizedR: number | null;
  givebackPct: number | null;
  thresholdPct: number | null;
  period: "pre" | "post"; // relative to 14:00 IST
  minutes: number | null;
  entrySlipBps: number | null;
  exitSlipBps: number | null;
  openBefore: number | null;
  openAfter: number | null;
  dailyNetR: number | null;
}

export function renderExitAlert(x: LabExitAlert): string {
  const id = requireTradeId(x.tradeId, "exit");
  return [
    `${(x.realizedR ?? 0) > 0 ? "✅" : "🛑"} ${LANE_GUIDE.EXEC_V1.tag} · EXIT`,
    `Contract: ${x.contract}`,
    `Trade ID: ${id}`,
    `Reason: ${x.exitReason}`,
    `Exit: ${rupee(x.exitPrice)} | Peak R reached: ${signedR(x.peakR)}R`,
    `Realized: ${signedR(x.realizedR)}R net after all charges`,
    `Peak giveback: ${num(x.givebackPct, 1)}% (threshold ${num(x.thresholdPct, 0)}% ${x.period}-14:00)`,
    `Duration: ${num(x.minutes, 0)} min`,
    `Slippage: entry ${num(x.entrySlipBps, 0)} bps / exit ${num(x.exitSlipBps, 0)} bps`,
    `Ledger: ${num(x.openBefore, 0)} open → ${num(x.openAfter, 0)} open | Daily net R: ${signedR(x.dailyNetR)}`,
  ].join("\n");
}

export interface LabEodSummary {
  date: string;
  closed: number;
  wins: number;
  losses: number;
  grossR: number | null;
  netR: number | null;
  exitReasons: Record<string, number>;
  avgSpreadPct: number | null;
  avgExitSlipBps: number | null;
  openCarried: number;
  readinessClosed: number;
  pf: number | null;
  maxDdR: number | null;
  gateAlerts: string[];
}

export function renderEodSummary(s: LabEodSummary): string {
  const reasons = Object.entries(s.exitReasons).map(([r, n]) => `${r}: ${n}`).join(", ") || "n/a";
  return [
    `📊 ${LANE_GUIDE.EXEC_V1.tag} · END OF DAY — ${s.date}`,
    `Trades closed: ${s.closed} | Wins: ${s.wins} | Losses: ${s.losses}`,
    `Gross R: ${signedR(s.grossR)} | Net R after charges: ${signedR(s.netR)}`,
    `Exit reasons: ${reasons}`,
    `Avg entry spread: ${num(s.avgSpreadPct)}% | Avg exit slippage: ${num(s.avgExitSlipBps, 0)} bps`,
    `Open positions carried: ${s.openCarried} (paper square-off complete)`,
    `Readiness ledger: ${s.readinessClosed} / 250 closed trades (exec-v1.2 only)`,
    `Net PF (rolling): ${num(s.pf)} | Max DD: ${num(s.maxDdR)}R`,
    `⚠️ Gate alerts: ${s.gateAlerts.length ? s.gateAlerts.join("; ") : "none"} | Next milestone: 250 trades`,
  ].join("\n");
}

// EOD goes out once, 15:32 (inclusive) to 16:00 IST (exclusive), and only when at least one trade closed that day.
export function shouldSendEod(now: Date, closedToday: number, alreadySentToday: boolean): boolean {
  const m = istMinutes(now).minutes;
  return !alreadySentToday && closedToday > 0 && m >= EOD_WINDOW_START_MIN && m < EOD_WINDOW_END_MIN;
}

export type AlertStatus = "SENT" | "ALERT_FAILED";
export type AlertSender = (text: string) => Promise<boolean>;

// Channel state: a failed send pauses that lane for new entries and marks the channel down. The first send that succeeds
// after that goes out as one ALERT_CHANNEL_DOWN recovery message, and every lane resumes.
export class LabAlertChannel {
  private channelDown = false;
  private paused = new Set<string>();

  isLanePaused(lane: string): boolean {
    return this.paused.has(lane);
  }

  async send(lane: string, text: string, sender: AlertSender): Promise<AlertStatus> {
    const ok = await sender(text).catch(() => false);
    if (!ok) {
      this.channelDown = true;
      this.paused.add(lane);
      return "ALERT_FAILED";
    }
    if (this.channelDown) {
      this.channelDown = false;
      this.paused.clear();
      await sender("ALERT_CHANNEL_DOWN: alert channel recovered; new entries resumed on all lanes.").catch(() => false);
    }
    return "SENT";
  }
}
