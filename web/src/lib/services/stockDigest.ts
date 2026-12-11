// The 15:40 IST post-market stock digest: new BUY / ACCUMULATE names from the NSE universe screen, plus held
// stocks that downgraded to TRIM / EXIT or entered an earnings caution window. One message per IST trading day.
//
// RESEARCH ONLY. Neither equity model graduated its In-Sample test, so this digest is a research summary and
// never an instruction to trade. Orders stay manual, in Upstox, decided by the operator.
import { istMinutes, isTradingDay, istToday } from "../time.ts";
import { escapeTelegramHtml, forgetAlert, rememberAlert, wasAlertRemembered } from "./notificationService.ts";
import { QVM_BADGE_LABEL, QVM_DIGEST_MIN } from "./qvmScore.ts";
import type { ScreenerRow } from "./marketScreener.ts";
import {
  laneStatus, positionalPicks, POSITIONAL_LANE_NAME, REGIME_LABEL, TELEGRAM_HEADER,
  type LaneStatus, type SwingRegime,
} from "./positionalSwingLane.ts";

export const DIGEST_START_MIN = 940; // 15:40 IST
export const DIGEST_END_MIN = 955; // 15:55 IST, exclusive
export const MAX_PICKS = 5; // 3 to 5 names: enough to act on, few enough to read
export const RESEARCH_BADGE = "MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING";

export interface HeldAction {
  symbol: string;
  rating: "TRIM" | "WATCH";
  reason: string;
}

export interface StockDigestInput {
  day: string;
  picks: readonly ScreenerRow[]; // already filtered to digestWorthy and ordered best first
  heldActions: readonly HeldAction[];
  scanned: number;
  universe: number;
  /** NIFTY 50 against its 200-DMA. Anything but ACTIVE means the positional lane opens nothing. */
  regime?: SwingRegime;
  /** VALIDATING until the operator promotes the lane. Defaults to the env flag. */
  status?: LaneStatus;
  /** Every screened row, for the positional lane section. Defaults to `picks`. */
  allRows?: readonly ScreenerRow[];
}

const rs = (x: number) => `₹${x.toFixed(2)}`;

export function buildStockDigest(i: StockDigestInput): string {
  const L: string[] = [];
  L.push(`📊 <b>POST-MARKET STOCK DIGEST</b> · ${i.day} · 15:40 IST`);
  L.push(`<i>${escapeTelegramHtml(RESEARCH_BADGE)}</i>`);
  L.push("");

  const picks = i.picks.slice(0, MAX_PICKS);
  L.push(`<b>1) New ${QVM_BADGE_LABEL.BUY} (QVM ≥ ${QVM_DIGEST_MIN}):</b>`);
  if (picks.length === 0) {
    L.push(`none today — no name cleared QVM ${QVM_DIGEST_MIN} on a breakout, momentum or volume trigger`);
  } else {
    for (const p of picks) {
      L.push(`• <b>${escapeTelegramHtml(p.symbol)}</b> · QVM ${p.qvm.score}/100`);
      const s = p.qvm.swing;
      if (s) {
        L.push(`  ${escapeTelegramHtml(s.horizonLabel)}`);
        L.push(`  Entry ${rs(s.entryLow)}–${rs(s.entryHigh)} | SL ${rs(s.stop)} (2.5× ATR) | 15–30d target ${rs(s.target)}`);
        L.push(`  Net after 2026 delivery charges: ${s.netReturnPct >= 0 ? "+" : ""}${s.netReturnPct.toFixed(2)}%`);
      }
      L.push(`  <i>${escapeTelegramHtml(p.qvm.rationale)}</i>`);
    }
  }
  L.push("");

  // The 15-30 day positional lane, named and headed separately from the intraday and short-swing lanes.
  const status = i.status ?? laneStatus();
  const regime = i.regime ?? "UNKNOWN";
  const swingPicks = positionalPicks(i.allRows ?? i.picks, regime);
  L.push(`<b>2) ${escapeTelegramHtml(TELEGRAM_HEADER[status])}</b>`);
  L.push(`<i>${escapeTelegramHtml(POSITIONAL_LANE_NAME)}</i>`);
  L.push(`Regime: ${escapeTelegramHtml(REGIME_LABEL[regime])}`);
  if (swingPicks.length === 0) {
    L.push(regime === "ACTIVE"
      ? `no positional setup cleared QVM ${QVM_DIGEST_MIN} today`
      : "lane opens nothing while the regime is not active");
  } else {
    for (const p of swingPicks) {
      L.push(`\u2022 <b>${escapeTelegramHtml(p.symbol)}</b> \u00b7 QVM ${p.score}/100 \u00b7 Horizon: 15\u201330 Calendar Days`);
      L.push(`  Entry ${rs(p.entryLow)}\u2013${rs(p.entryHigh)} | 2.5\u00d7 ATR SL ${rs(p.stop)} | 15\u201330d target ${rs(p.target)}`);
      L.push(`  Net after 2026 delivery STT + DP: ${p.netReturnPct >= 0 ? "+" : ""}${p.netReturnPct.toFixed(2)}%`);
      L.push(`  <i>${escapeTelegramHtml(p.rationale)}</i>`);
    }
  }
  if (status === "VALIDATING") {
    L.push("<i>Paper only: this lane has not been promoted. Its In-Sample test did not beat NIFTY 50 per unit of drawdown.</i>");
  }
  L.push("");

  L.push("<b>3) Held stocks needing a look:</b>");
  if (i.heldActions.length === 0) {
    L.push("none — no holding downgraded to TRIM / EXIT and none is inside an earnings caution window");
  } else {
    for (const h of i.heldActions) {
      const label = h.rating === "TRIM" ? QVM_BADGE_LABEL.AVOID : QVM_BADGE_LABEL.HOLD;
      L.push(`• <b>${escapeTelegramHtml(h.symbol)}</b> → ${label} · ${escapeTelegramHtml(h.reason)}`);
    }
  }
  L.push("");
  L.push(`<i>Screened ${i.scanned} of ${i.universe} NSE universe names. Research only: place any order yourself in Upstox.</i>`);
  return L.join("\n");
}

export function inStockDigestWindow(now: Date): boolean {
  const { minutes } = istMinutes(now);
  return isTradingDay(istToday(now)) && minutes >= DIGEST_START_MIN && minutes < DIGEST_END_MIN;
}

export interface StockDigestDeps {
  rows: () => Promise<readonly ScreenerRow[]>;
  heldActions: () => Promise<readonly HeldAction[]>;
  coverage: () => { scanned: number; universe: number };
  send: (text: string) => Promise<boolean>;
  regime?: SwingRegime;
  status?: LaneStatus;
}

// Sends the digest once for the day. Returns true only when it was delivered now.
export async function runStockDigest(now: Date, deps: StockDigestDeps): Promise<boolean> {
  if (!inStockDigestWindow(now)) return false;
  const day = istToday(now);
  const key = `STOCKDIGEST|${day}`;
  if (wasAlertRemembered(key)) return false;
  rememberAlert(key, now.getTime());
  try {
    const rows = await deps.rows();
    const picks = rows.filter((r) => r.digestWorthy);
    const heldActions = await deps.heldActions();
    const { scanned, universe } = deps.coverage();
    const text = buildStockDigest({
      day, picks, heldActions, scanned, universe,
      regime: deps.regime, status: deps.status, allRows: rows,
    });
    if (await deps.send(text)) return true;
  } catch {
    // Fall through: a failed build or send releases the claim below, so the next tick in the window retries.
  }
  forgetAlert(key);
  return false;
}
