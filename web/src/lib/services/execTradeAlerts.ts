// Telegram alerts for exec-v1.2 paper trades. dispatchPendingTradeAlerts runs after each cycle and each open attempt: it
// sends the entry alert for every open exec-v1.2 trade with none yet, and the exit alert for every closed one. Each outcome
// is written onto the trade (entryAlertStatus / exitAlertStatus). A failed send is recorded as ALERT_FAILED, not retried.
import type { PaperTrade } from "../paperTypes.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { LabAlertChannel, renderEntryAlert, renderExitAlert, type AlertStatus, type AlertSender, type LabEntryAlert, type LabExitAlert } from "../lab/labAlertMessages.ts";
import { istMinutes, istToday } from "../time.ts";
import { sendTelegramMessage } from "./notificationService.ts";

export const EXEC_V12_LANE = "exec-v1.2";
export const execAlertChannel = new LabAlertChannel();

const telegramSender: AlertSender = async (text) => (await sendTelegramMessage(text)).success;

export interface AlertLedger {
  getTrades(): PaperTrade[];
  recordAlertStatus(tradeId: string, field: "entryAlertStatus" | "exitAlertStatus", status: "SENT" | "ALERT_FAILED"): boolean;
}

const finite = (x: number | null | undefined): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

// R per unit of the stop distance at entry; null when the stop is not below entry.
function rOf(price: number, entry: number, stop: number): number | null {
  const risk = entry - stop;
  return risk > 0 ? (price - entry) / risk : null;
}

export function entryAlertFor(t: PaperTrade): LabEntryAlert {
  const leg = t.legs[0];
  const entry = t.entryPrice;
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
    underlyingLevel: null, // trigger level lands with the Layer 1 commit
    t1: finite(t.target1),
    t1R: rOf(t.target1, entry, t.stopLoss),
    t2: finite(t.target2),
    t2R: rOf(t.target2, entry, t.stopLoss),
    beFloor: null, // net breakeven floor lands with the Layer 3 commit
    setupReason: t.strategy ?? null,
    rvol: null,
  };
}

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
    exitReason: t.exitReason ?? t.status,
    exitPrice: finite(t.exitPrice),
    peakR,
    realizedR,
    givebackPct,
    thresholdPct: null, // time-dependent giveback threshold lands with the Layer 3 commit
    period: istMinutes(exitedOn).minutes < 14 * 60 ? "pre" : "post",
    minutes: t.entryTimestamp && t.exitTimestamp ? (new Date(t.exitTimestamp).getTime() - new Date(t.entryTimestamp).getTime()) / 60_000 : null,
    entrySlipBps: null, // slippage fields land with the Layer 3 commit
    exitSlipBps: null,
    openBefore: null, // ledger open counts are not wired yet
    openAfter: null,
    dailyNetR,
  };
}

const inFlight = new Set<string>();

// Sends each pending entry and exit alert once. Returns how many outcomes were recorded this call.
export async function dispatchPendingTradeAlerts(ledger: AlertLedger, now: Date, send: AlertSender = telegramSender): Promise<number> {
  let recorded = 0;
  for (const t of ledger.getTrades()) {
    if (t.filterVersion !== EXEC_V1_2_FILTER_VERSION || inFlight.has(t.id)) continue;
    const pendingEntry = t.status === "OPEN" && !t.entryAlertStatus;
    const pendingExit = t.status !== "OPEN" && t.status !== "PENDING" && !!t.exitTimestamp && !t.exitAlertStatus;
    if (!pendingEntry && !pendingExit) continue;
    inFlight.add(t.id);
    try {
      const field = pendingEntry ? "entryAlertStatus" : "exitAlertStatus";
      const text = pendingEntry ? renderEntryAlert(entryAlertFor(t)) : renderExitAlert(exitAlertFor(t, ledger, now));
      const status: AlertStatus = await execAlertChannel.send(EXEC_V12_LANE, text, send);
      if (ledger.recordAlertStatus(t.id, field, status)) recorded++;
    } catch {
      // A render error (missing trade_id) sends nothing and records nothing: the trade stays pending and visible as such.
    } finally {
      inFlight.delete(t.id);
    }
  }
  return recorded;
}
