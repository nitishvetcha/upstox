// Telegram alerts for exec-v1.2 paper trades. dispatchPendingTradeAlerts runs after each cycle and each open attempt: it
// sends the entry alert for every open exec-v1.2 trade with none yet, and the exit alert for every closed one. Each outcome
// is written onto the trade (entryAlertStatus / exitAlertStatus). A failed send is recorded as ALERT_FAILED, not retried.
import type { PaperTrade } from "../paperTypes.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { LabAlertChannel, renderEntryAlert, renderExitAlert, type AlertStatus, type AlertSender, type LabEntryAlert, type LabExitAlert } from "../lab/labAlertMessages.ts";
import { istMinutes, istToday } from "../time.ts";
import { sendTelegramMessage } from "./notificationService.ts";
import { actionVerdict, type ActionVerdict } from "../recommendations/actionVerdict.ts";
import { entryTimeBlock } from "../recommendations/entryGate.ts";
import { gradeCandidate } from "../recommendations/grade.ts";
import { oneLotRiskLine } from "../recommendations/decision.ts";
import { getRiskConfig } from "./risk/riskConfig.ts";
import { labCardMoney } from "../lab/cardMoney.ts";
import { tradingDaysUntil } from "../recommendations/rationale.ts";
import { dailyRiskWithManual } from "../execution/guardState.ts";
import { dueMilestones, milestoneText } from "./tradeMilestones.ts";
import { getPaperOpportunity } from "./paperOpportunityStore.ts";
import { LAB_ALERT_FRESH_MS } from "../lab/labAlerts.ts";

export const EXEC_V12_LANE = "exec-v1.2";
export const execAlertChannel = new LabAlertChannel();

const telegramSender: AlertSender = async (text) => (await sendTelegramMessage(text)).success;

export interface AlertLedger {
  getTrades(): PaperTrade[];
  recordAlertStatus(tradeId: string, field: "entryAlertStatus" | "exitAlertStatus", status: "SENT" | "ALERT_FAILED"): boolean;
  recordEntryBuy(tradeId: string): boolean;
  recordMilestone(tradeId: string, key: string): boolean;
}

// A milestone needs a live price this fresh; an older quote is not a basis for "move your stop".
const MILESTONE_MAX_QUOTE_AGE_MS = 120_000;
const milestoneInFlight = new Set<string>();

const finite = (x: number | null | undefined): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

// R per unit of the stop distance at entry; null when the stop is not below entry.
function rOf(price: number, entry: number, stop: number): number | null {
  const risk = entry - stop;
  return risk > 0 ? (price - entry) / risk : null;
}

// Context the verdict needs that the trade alone does not carry: the linked opportunity's conviction and the day's lockout.
export interface EntryContext { grade?: string | null; lockedOut?: boolean | null; now?: Date }

export function entryAlertFor(t: PaperTrade, ctx: EntryContext = {}): LabEntryAlert {
  const leg = t.legs[0];
  const entry = t.entryPrice;
  const money = labCardMoney({ entry, stop: t.stopLoss, target1: t.target1, lotSize: t.quantity });
  const fill = gradeCandidate({ entry_spread_pct: finite(t.entrySpreadPct), entry_quote_age_ms: t.entryQuoteAgeMs ?? null });
  const verdict: ActionVerdict = actionVerdict({
    lane: "EXEC_V1",
    underlying: String(t.index),
    conviction: ctx.grade ?? null,
    fill,
    ltp: leg?.entryLtp ?? null, // the LTP at entry: the price the fill was taken from
    maxEntry: money.maxEntry,
    lockedOut: ctx.lockedOut ?? null,
    gateBlock: ctx.now ? entryTimeBlock("EXEC_V1", t.expiry, ctx.now) : null,
  });
  const { accountCapital, riskPerTradePercent } = getRiskConfig();
  const risk = oneLotRiskLine({ ltp: entry, stop: t.stopLoss, lotSize: t.quantity }, (accountCapital * riskPerTradePercent) / 100);
  return {
    tradeId: t.id,
    lane: EXEC_V12_LANE,
    symbol: String(t.index).toUpperCase(),
    strike: leg?.strike ?? null,
    optionType: leg?.type ?? null,
    expiry: t.expiry ?? null,
    side: leg?.side ?? "BUY",
    qty: t.quantity,
    lots: t.lots,
    entryPrice: entry,
    fillSide: leg?.side === "SELL" ? "bid" : "ask",
    spreadPct: finite(t.entrySpreadPct),
    quoteAgeS: t.entryQuoteAgeMs != null ? t.entryQuoteAgeMs / 1000 : null,
    premiumStop: finite(t.stopLoss),
    premiumStopPct: entry > 0 ? ((entry - t.stopLoss) / entry) * 100 : null,
    underlyingLevel: null, // populate as v1.2.1 fills
    t1: finite(t.target1),
    t1R: rOf(t.target1, entry, t.stopLoss),
    t2: finite(t.target2),
    t2R: rOf(t.target2, entry, t.stopLoss),
    beFloor: null, // populate as v1.2.1 fills
    setupReason: t.strategy ?? null,
    rvol: null,
    grade: ctx.grade ?? null,
    fillGrade: fill,
    maxEntry: money.maxEntry,
    ltp: leg?.entryLtp ?? null,
    capital1Lot: entry * t.quantity, // quantity is one lot's units, the same basis labCardMoney uses
    netT1: money.netAtTarget1,
    netRr: money.netAtTarget1 !== null && money.netAtStop !== null && money.netAtStop < 0 ? money.netAtTarget1 / -money.netAtStop : null,
    dte: t.expiry ? tradingDaysUntil(istToday(ctx.now ?? new Date()), t.expiry) : null,
    verdict,
    riskLine: risk ? `${risk.over ? "⚠️ " : ""}${risk.text}` : null,
  };
}

// Milestone alerts for an open BUY trade: break-even at +0.6R net, and the approach to T1. A milestone is recorded on the
// trade only after its send succeeds, so a failed send is retried on the next cycle.
export async function dispatchTradeMilestones(ledger: AlertLedger, now: Date, send: AlertSender = telegramSender): Promise<number> {
  let sent = 0;
  for (const t of ledger.getTrades()) {
    const leg = t.legs[0];
    if (t.status !== "OPEN" || t.filterVersion !== EXEC_V1_2_FILTER_VERSION || t.entryBuy !== true || !leg) continue;
    if ((t.lots ?? 1) !== 1 || milestoneInFlight.has(t.id)) continue; // one lot only, the guarded calibration size
    const ltp = t.currentPrice;
    const ageMs = t.marketDataTimestamp ? now.getTime() - Date.parse(t.marketDataTimestamp) : Number.NaN;
    if (ltp === null || !Number.isFinite(ltp) || !(ageMs >= 0 && ageMs <= MILESTONE_MAX_QUOTE_AGE_MS)) continue; // fail closed: no fresh price, no alert
    const due = dueMilestones({ entry: t.entryPrice, t1: t.target1, lot: t.quantity, riskAmount: t.riskAmount, ltp, sent: t.milestonesSent ?? [] });
    for (const key of due) {
      milestoneInFlight.add(t.id);
      try {
        const text = milestoneText(key, {
          contract: contractOf(t),
          tradeId: t.id, entry: t.entryPrice, stop: t.stopLoss, t1: t.target1, ltp, lot: t.quantity,
        });
        if ((await send(text)) && ledger.recordMilestone(t.id, key)) sent++;
      } catch {
        // A send error leaves the milestone unrecorded, so the next cycle retries it.
      } finally {
        milestoneInFlight.delete(t.id);
      }
    }
  }
  return sent;
}

const contractOf = (t: PaperTrade): string => `${String(t.index).toUpperCase()} ${t.legs[0]?.strike ?? ""} ${t.legs[0]?.type ?? ""} · exp ${t.expiry ?? "n/a"}`;

export function exitAlertFor(t: PaperTrade, ledger: AlertLedger, now: Date): LabExitAlert {
  const realizedR = t.riskAmount > 0 && t.realizedPnL != null ? t.realizedPnL / t.riskAmount : null;
  const peakR = finite(t.peakNetR);
  const givebackPct = peakR !== null && peakR > 0 && realizedR !== null ? (1 - realizedR / peakR) * 100 : null;
  const exitedOn = t.exitTimestamp ? new Date(t.exitTimestamp) : now;
  const sameDay = (x: PaperTrade) => x.exitTimestamp && istToday(new Date(x.exitTimestamp)) === istToday(exitedOn);
  const dailyNetR = ledger.getTrades()
    .filter((x) => x.filterVersion === EXEC_V1_2_FILTER_VERSION && x.status !== "OPEN" && sameDay(x) && x.riskAmount > 0 && x.realizedPnL != null)
    .reduce((sum, x) => sum + (x.realizedPnL as number) / x.riskAmount, 0);
  return {
    tradeId: t.id,
    contract: contractOf(t),
    exitReason: t.exitReason ?? t.status,
    exitPrice: finite(t.exitPrice),
    peakR,
    realizedR,
    givebackPct,
    thresholdPct: null, // populate as v1.2.1 fills
    period: istMinutes(exitedOn).minutes < 14 * 60 ? "pre" : "post",
    minutes: t.entryTimestamp && t.exitTimestamp ? (new Date(t.exitTimestamp).getTime() - new Date(t.entryTimestamp).getTime()) / 60_000 : null,
    entrySlipBps: null, // populate as v1.2.1 fills
    exitSlipBps: null,
    openBefore: null, // ledger open counts are not wired yet
    openAfter: null,
    dailyNetR,
  };
}

const inFlight = new Set<string>();

// Manual entry routes call this before they open a trade: while the exec-v1.2 lane is paused (a failed Telegram send,
// not yet recovered), no new entry opens, the same rule the automated open flow follows.
export function execEntryBlockedByAlerts(): string | null {
  return execAlertChannel.isLanePaused(EXEC_V12_LANE) ? "ALERT_CHANNEL_DOWN: Telegram alerts are down, no new entries" : null;
}

// Sends each pending entry and exit alert once. Returns how many outcomes were recorded this call.
// Only A/A+ entries with a green or blue verdict reach Telegram; a suppressed entry records nothing, and its exit is held
// back too (entryAlertStatus must be SENT), so no exit goes out for a trade the channel never announced.
export async function dispatchPendingTradeAlerts(ledger: AlertLedger, now: Date, send: AlertSender = telegramSender): Promise<number> {
  let recorded = 0;
  const lockedOut = dailyRiskWithManual(ledger.getTrades(), now)?.lockedOut ?? null;
  let entryBuy = false;
  const nowMs = now.getTime();
  const fresh = (iso: string | null) => iso !== null && nowMs - Date.parse(iso) >= 0 && nowMs - Date.parse(iso) <= LAB_ALERT_FRESH_MS;
  for (const t of ledger.getTrades()) {
    if (t.filterVersion !== EXEC_V1_2_FILTER_VERSION || inFlight.has(t.id)) continue;
    const pendingEntry = t.status === "OPEN" && !t.entryAlertStatus && fresh(t.entryTimestamp);
    const pendingExit = t.status !== "OPEN" && t.status !== "PENDING" && !!t.exitTimestamp && !t.exitAlertStatus && t.entryAlertStatus === "SENT";
    if (!pendingEntry && !pendingExit) continue;
    inFlight.add(t.id);
    try {
      const field = pendingEntry ? "entryAlertStatus" : "exitAlertStatus";
      let text: string;
      if (pendingEntry) {
        const grade = t.opportunityId ? getPaperOpportunity(t.opportunityId)?.grade ?? null : null;
        const alert = entryAlertFor(t, { grade, lockedOut, now });
        if (alert.verdict?.buy !== true) continue; // only an actionable BUY reaches Telegram. These are entry-time prices, so a WAIT here never turns; buyAlerts.ts re-checks it live
        entryBuy = alert.verdict.buy === true;
        text = renderEntryAlert(alert);
      } else {
        text = renderExitAlert(exitAlertFor(t, ledger, now));
      }
      const status: AlertStatus = await execAlertChannel.send(EXEC_V12_LANE, text, send);
      if (ledger.recordAlertStatus(t.id, field, status)) recorded++;
      // Only a delivered BUY entry makes the trade eligible for milestone alerts.
      if (pendingEntry && status === "SENT" && entryBuy) ledger.recordEntryBuy(t.id);
    } catch {
      // A render error (missing trade_id) sends nothing and records nothing: the trade stays pending and visible as such.
    } finally {
      inFlight.delete(t.id);
    }
  }
  return recorded;
}
