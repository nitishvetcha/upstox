// Strategy Lab Telegram alerts: entry and exit for the live paper lanes (Option Runner, 5m Candle) and a post-market
// digest at 15:32 IST. Paper research only, kept apart from the Exec-V1 signal alerts and the RESEARCH ONLY swing
// messages by their own headers. The paper cycle calls runLabAlerts once per cycle: it reads the ledger, so every path
// that opens or closes a lab trade (open flow, engine evaluation, deadline sweep) is covered.
import { rationaleLine } from "../recommendations/rationale.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { escapeTelegramHtml, signedRupees } from "../services/notificationService.ts";
import { istMinutes, istToday, isTradingDay } from "../time.ts";
import { labCardMoney } from "./cardMoney.ts";
import { actionVerdict, type ActionVerdict, type VerdictLane } from "../recommendations/actionVerdict.ts";
import { gradeCandidate } from "../recommendations/grade.ts";
import { dailyRisk } from "../execution/guardState.ts";
import { runnerRvolAt, tradingDaysAfter } from "./runner.ts";
import { DAILY_CONTEXT_INDEXES, type DailyContextRow, type LabBarReadiness } from "./scanStatus.ts";
import { regimeLine } from "./present.ts";
import type { RegimeCode } from "./candleRegime.ts";

export const ALERTED_LAB_PROFILES = {
  "lab-options-runner": "OPTION RUNNER", "lab-candle-5m": "5M CANDLE", "lab-focused-nifty-orb": "FOCUSED NIFTY ORB", "lab-nifty-confluence": "CONFLUENCE SCANNER",
} as const;
type AlertedProfile = keyof typeof ALERTED_LAB_PROFILES;
const isAlerted = (p: unknown): p is AlertedProfile => typeof p === "string" && p in ALERTED_LAB_PROFILES;

// An entry or exit older than this is not announced: after a redeploy without the durable dedup keys, old trades stay quiet.
export const LAB_ALERT_FRESH_MS = 30 * 60_000;
export const LAB_DIGEST_FROM_MIN = 15 * 60 + 32;
const LAB_DIGEST_TO_MIN = 16 * 60; // a process that starts later skips the day rather than send a stale digest

export type LabExitKind = "TARGET" | "TRAIL_STOP" | "STOP" | "EOD_EXIT" | "PROFIT_LOCK_EXIT" | "MOMENTUM_FADE_EXIT";
const CLOSED = new Set(["TARGET_HIT", "STOPPED_OUT", "EXPIRED", "CLOSED", "SETTLEMENT_PENDING", "SETTLED_VERIFIED", "SETTLEMENT_UNVERIFIED"]);

// Ledger exit reason → the four alert kinds. Manual closes and cancellations are not announced.
export function labExitKind(reason: PaperTrade["exitReason"]): LabExitKind | null {
  switch (reason) {
    case "TARGET": return "TARGET";
    case "PROFIT_LOCK_EXIT": case "MOMENTUM_FADE_EXIT": return reason;
    case "TRAILING_SL": case "BREAKEVEN_STOP": return "TRAIL_STOP";
    case "STOP_LOSS": case "OVERNIGHT_GAP_EXIT": return "STOP";
    case "EOD_SQUARE_OFF": case "EXPIRY": case "SETTLEMENT": case "TIME_EXIT_45M": case "TIME_EXIT_25M": case "TIME_EXIT_8M":
    case "TIME_EXIT_EXPIRY": case "TIME_EXIT_3D": return "EOD_EXIT";
    default: return null;
  }
}

export function labNetR(trade: Pick<PaperTrade, "realizedPnL" | "riskAmount">): number | null {
  return trade.realizedPnL !== null && trade.riskAmount > 0 ? trade.realizedPnL / trade.riskAmount : null;
}
const fmtR = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
const rs = (n: number) => `₹${n.toFixed(1)}`;
const contractOf = (t: PaperTrade) => {
  const leg = t.legs[0];
  return `${String(t.index).toUpperCase()} ${leg ? `${leg.strike} ${leg.type}` : ""} · exp ${t.expiry}`.replace(/\s+/g, " ");
};

// Lab lanes: only the runner on the live indexes can be real-money eligible; the 5m candle lab is paper only.
export function labEntryVerdict(trade: PaperTrade, opp: PaperOpportunity | null, lockedOut: boolean | null): ActionVerdict {
  const money = labCardMoney({ entry: trade.entryPrice, stop: trade.stopLoss, target1: trade.target1, lotSize: trade.quantity });
  return actionVerdict({
    lane: (trade.strategyProfile === "lab-options-runner" ? "OPTION_RUNNER" : "CANDLE_5M") as VerdictLane,
    underlying: String(trade.index),
    conviction: opp?.grade ?? null,
    fill: gradeCandidate({ entry_spread_pct: trade.entrySpreadPct ?? opp?.spread ?? null, entry_quote_age_ms: trade.entryQuoteAgeMs ?? null }),
    ltp: trade.legs[0]?.entryLtp ?? null,
    maxEntry: money.maxEntry,
    lockedOut,
  });
}

export function labEntryMessage(trade: PaperTrade, opp: PaperOpportunity | null, now: Date, lockedOut: boolean | null = null): string {
  const profile = trade.strategyProfile as AlertedProfile;
  const leg = trade.legs[0];
  const money = labCardMoney({ entry: trade.entryPrice, stop: trade.stopLoss, target1: trade.target1, lotSize: trade.quantity });
  const verdict = labEntryVerdict(trade, opp, lockedOut);
  const bars = opp?.labMeta?.bars ?? [];
  const rvol = bars.length ? runnerRvolAt(bars, bars.length - 1) : null;
  const dte = /^\d{4}-\d{2}-\d{2}$/.test(trade.expiry) ? tradingDaysAfter(istToday(now), trade.expiry) : null;
  const runner = profile === "lab-options-runner";
  const focused = profile === "lab-focused-nifty-orb";
  const confluence = profile === "lab-nifty-confluence";
  const cm = opp?.labMeta?.confluence ?? null;
  const pctText = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);
  // Warning tags from the lane (focusedNiftyOrb.ts): shown in the alert, never a block.
  const warnings = (opp?.reasons ?? []).filter((r) => /^(ONE_LOT_|DELTA_UNKNOWN|EVENT_RISK|0DTE|NEWS_SENTIMENT)/.test(r));
  return [
    `<b>${verdict.headline}</b>`,
    focused
      ? `🎯 <b>[FOCUSED NIFTY ORB] — ${escapeTelegramHtml(String(trade.index).toUpperCase())} ATM ${leg?.type ?? ""}</b>`
      : confluence
        ? `🔥 <b>[CONFLUENCE SCANNER] — ${escapeTelegramHtml(String(trade.index).toUpperCase())} ATM ${leg?.type ?? ""}</b>`
        : `⚡ <b>STRATEGY LAB · ${ALERTED_LAB_PROFILES[profile]}</b>`,
    verdict.sendTelegram && runner
      ? `🟢 <b>[GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]</b>`
      : `🧪 <i>Paper trade · research lane, not Exec-V1 · do not trade live</i>`,
    `<b>Lane:</b> ${escapeTelegramHtml(profile)} | <b>Grade:</b> ${escapeTelegramHtml(opp?.grade ?? "UNGRADED")}`,
    `<b>Underlying:</b> ${escapeTelegramHtml(String(trade.index).toUpperCase())}`,
    `<b>Contract:</b> ${escapeTelegramHtml(contractOf(trade))} (${trade.quantity} qty)`,
    `<b>Entry LTP:</b> ${leg ? rs(leg.entryLtp) : "n/a"} | <b>Fill:</b> ${rs(trade.entryPrice)}`,
    `<b>Max entry:</b> ${money.maxEntry === null ? "n/a" : rs(money.maxEntry)}`,
    `<b>Stop:</b> ${rs(trade.stopLoss)}`,
    `<b>${focused ? "2R target" : "Target"}:</b> ${rs(trade.target1)}${runner ? " <i>(reference only: the runner exits on its trailing stop)</i>" : ""}`,
    `<b>Mid spread:</b> ${opp?.spread == null ? "n/a" : `${opp.spread.toFixed(2)}%`} | <b>RVOL:</b> ${rvol === null ? "n/a" : `${rvol.toFixed(2)}x`} | <b>DTE:</b> ${dte === null ? "n/a" : `${dte} trading days`}`,
    `<b>Net ₹ at target:</b> ${money.netAtTarget1 === null ? "n/a" : signedRupees(money.netAtTarget1)} | <b>at stop:</b> ${money.netAtStop === null ? "n/a" : signedRupees(money.netAtStop)} <i>(after 2026 charges)</i>`,
    escapeTelegramHtml(rationaleLine({
      conviction: opp?.grade ?? null,
      fill: gradeCandidate({ entry_spread_pct: opp?.spread ?? null, entry_quote_age_ms: trade.entryQuoteAgeMs ?? null }),
      spreadPct: opp?.spread ?? null,
      quoteAgeMs: trade.entryQuoteAgeMs ?? null,
      netRr: money.netAtTarget1 !== null && money.netAtStop !== null && money.netAtStop < 0 ? money.netAtTarget1 / -money.netAtStop : null,
      dte,
      rvol,
      trendAligned: null,
    })),
    ...(focused && warnings.length ? [`⚠ <b>Warnings:</b> ${escapeTelegramHtml(warnings.join(" · "))}`] : []),
    ...(confluence && cm ? [
      `<b>Trigger:</b> ${cm.direction === "CE" ? "PDH" : "PDL"} ${rs(cm.breakLevel)} broken (prev close ${rs(cm.previousClose)}) · vol ${cm.volumeRatio.toFixed(2)}x · body ${Math.round(cm.bodyShare * 100)}%`,
      `<b>ATM OI ${cm.oiWindowMinutes}m:</b> CE ${pctText(cm.ceOiChangePct)} · PE ${pctText(cm.peOiChangePct)} · ticks ${cm.distinctOiTicks} · span ${cm.oiSpanMinutes}m`,
      `<b>Heavyweights:</b> ${cm.heavyweightGreen}/${cm.heavyweightTotal} ${cm.direction === "CE" ? "above" : "below"} prev close · strike ${cm.strike}${cm.expiryTag ? ` · ${cm.expiryTag} (informational)` : ""}${cm.rolledToNextExpiry ? " · rolled to next expiry" : ""}`,
    ] : []),
  ].join("\n");
}

export function labExitMessage(trade: PaperTrade, kind: LabExitKind): string {
  const net = trade.realizedPnL ?? 0;
  return [
    `${net > 0 ? "✅" : "🛑"} <b>STRATEGY LAB EXIT</b> · ${ALERTED_LAB_PROFILES[trade.strategyProfile as AlertedProfile] ?? ""}`,
    `<b>Contract:</b> ${escapeTelegramHtml(contractOf(trade))}`,
    `<b>Exit:</b> ${kind}${trade.exitPrice !== null ? ` at ${rs(trade.exitPrice)}` : ""} (entry ${rs(trade.entryPrice)})`,
    `<b>Net R:</b> ${fmtR(labNetR(trade))} | <b>Net ₹:</b> ${signedRupees(net)} <i>(after charges)</i>`,
    kind === "PROFIT_LOCK_EXIT" || kind === "MOMENTUM_FADE_EXIT" ? `<b>Peak reached:</b> ${fmtR(trade.peakNetR ?? null)} → <b>locked at exit:</b> ${fmtR(labNetR(trade))}` : "",
  ].filter(Boolean).join("\n");
}

export interface LabDigestInput {
  day: string;
  readiness: LabBarReadiness[];
  dailyContext: DailyContextRow[];
  trades: PaperTrade[];
  spreadBlocks: number;
  regime?: Partial<Record<RegimeCode, number>>;
}

// Mirrors the /opportunities Strategy Lab card: readiness per index, today's lab trades, and the gate rejections.
export function labEodDigest(input: LabDigestInput): string {
  const lines = [`📊 <b>STRATEGY LAB EOD SUMMARY</b> · ${input.day}`, `🧪 <i>Paper research lanes · not Exec-V1</i>`, "", "<b>Readiness</b>"];
  for (const index of DAILY_CONTEXT_INDEXES) {
    const rows = input.readiness.filter((r) => r.index === index && isAlerted(r.lane));
    const bars = rows.length ? rows.map((r) => `${r.lane === "lab-options-runner" ? "runner" : "candle"} ${r.blocker ? `✗ ${escapeTelegramHtml(r.blocker)}` : `${r.bars} bars ✓`}`).join(", ") : "no scan";
    const ctx = input.dailyContext.find((r) => r.index === index);
    const atr = ctx?.state === "LOADED" && ctx.atr14 !== null ? `ATR14 ${ctx.atr14.toFixed(1)}` : `ATR ${ctx ? ctx.state.toLowerCase() : "not fetched"}`;
    lines.push(`• ${index}: ${bars} · ${atr}`);
  }
  const today = input.trades.filter((t) => isAlerted(t.strategyProfile) && (istDay(t.exitTimestamp) === input.day || t.status === "OPEN"));
  const closed = today.filter((t) => CLOSED.has(t.status) && istDay(t.exitTimestamp) === input.day);
  const open = today.filter((t) => t.status === "OPEN");
  lines.push("", `<b>Closed today (${closed.length})</b>`);
  for (const t of closed) lines.push(`• ${escapeTelegramHtml(contractOf(t))} ${labExitKind(t.exitReason) ?? t.exitReason ?? ""} ${fmtR(labNetR(t))} ${signedRupees(t.realizedPnL ?? 0)}`);
  if (closed.length) lines.push(`Net: ${fmtR(closed.reduce((a, t) => a + (labNetR(t) ?? 0), 0))} · ${signedRupees(closed.reduce((a, t) => a + (t.realizedPnL ?? 0), 0))}`);
  lines.push(`<b>Open (${open.length})</b>`);
  for (const t of open) lines.push(`• ${escapeTelegramHtml(contractOf(t))} unrealized ${t.unrealizedPnL === null ? "n/a" : signedRupees(t.unrealizedPnL)}`);
  const gates: Record<string, number> = { rvol_gate: 0, prior_break: 0, trend: 0, spread: input.spreadBlocks };
  for (const r of input.readiness) for (const [k, n] of Object.entries(r.latest?.gates ?? {})) gates[k] = (gates[k] ?? 0) + n;
  const top = Object.entries(gates).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 6);
  lines.push("", `<b>Gate rejections</b>: ${top.length ? top.map(([k, n]) => `${k} ${n}`).join(" · ") : "none"}`);
  const regime = regimeLine(input.regime);
  if (regime) lines.push(escapeTelegramHtml(regime));
  return lines.join("\n");
}

function istDay(iso: string | null | undefined): string | null {
  return iso ? istToday(new Date(iso)) : null;
}

export interface LabAlertDeps {
  now: Date;
  trades: PaperTrade[];
  opportunity(id: string): PaperOpportunity | null;
  readiness: LabBarReadiness[];
  dailyContext: DailyContextRow[];
  spreadBlocks(day: string): number;
  // Today's 5M Candle regime tally for the EOD digest (regimeLog.ts). Optional: omitted means no regime line.
  regime?(day: string): Partial<Record<RegimeCode, number>>;
  // Dedup: claim returns false when the key was already claimed; release frees a claim whose send failed.
  claim(key: string): boolean;
  release(key: string): void;
  // Today's realised real-money P&L from the operator's manual journal, so a real loss trips the same ₹5,000
  // breaker as a paper loss. Omitted means zero: only pass it when the journal has genuinely been read.
  manualRealizedRs?(): number;
  // The entry alert went out: written onto the trade, so the exit does not depend on the 24h claim.
  markEntryAnnounced?(tradeId: string): void;
  // Fallback for trades opened before the trade carried the flag: whether the entry claim is still held. Default: true.
  announced?(key: string): boolean;
  send(text: string): Promise<boolean>;
}

// One pass: entry alerts, exit alerts, then the digest when its window is open. Each key is sent at most once.
export async function runLabAlerts(deps: LabAlertDeps): Promise<{ entries: number; exits: number; digest: boolean }> {
  const nowMs = deps.now.getTime();
  const fresh = (iso: string | null) => iso !== null && nowMs - Date.parse(iso) >= 0 && nowMs - Date.parse(iso) <= LAB_ALERT_FRESH_MS;
  const out = { entries: 0, exits: 0, digest: false };
  const deliver = async (key: string, text: () => string) => {
    if (!deps.claim(key)) return false;
    const ok = await deps.send(text()).catch(() => false);
    if (!ok) deps.release(key);
    return ok;
  };
  const lockedOut = dailyRisk(deps.trades, deps.now, deps.manualRealizedRs?.() ?? 0)?.lockedOut ?? null;
  for (const t of deps.trades) {
    if (!isAlerted(t.strategyProfile) || t.instrumentType === "STOCK") continue;
    if (t.status !== "PENDING" && t.status !== "CANCELLED" && t.status !== "REJECTED" && fresh(t.entryTimestamp)) {
      const opp = t.opportunityId ? deps.opportunity(t.opportunityId) : null;
      // Option Runner entries reach Telegram only on a green or blue verdict (A/A+ with a usable fill); candle entries stay paper.
      const sendable = t.strategyProfile !== "lab-options-runner" || labEntryVerdict(t, opp, lockedOut).sendTelegram;
      if (sendable && await deliver(`LAB_ENTRY|${t.id}`, () => labEntryMessage(t, opp, deps.now, lockedOut))) {
        out.entries++;
        deps.markEntryAnnounced?.(t.id);
      }
    }
    const kind = labExitKind(t.exitReason);
    // An exit goes out only when its entry was announced: the trade's own flag, else a still-held entry claim (older trades).
    const entryAnnounced = t.entryAlertStatus === "SENT" || (deps.announced?.(`LAB_ENTRY|${t.id}`) ?? true);
    if (kind && CLOSED.has(t.status) && fresh(t.exitTimestamp) && entryAnnounced) {
      if (await deliver(`LAB_EXIT|${t.id}`, () => labExitMessage(t, kind))) out.exits++;
    }
  }
  const day = istToday(deps.now);
  const minute = istMinutes(deps.now).minutes;
  if (isTradingDay(day) && minute >= LAB_DIGEST_FROM_MIN && minute < LAB_DIGEST_TO_MIN) {
    out.digest = await deliver(`LAB_EOD|${day}`, () => labEodDigest({ day, readiness: deps.readiness, dailyContext: deps.dailyContext, trades: deps.trades, spreadBlocks: deps.spreadBlocks(day), regime: deps.regime?.(day) }));
  }
  return out;
}
