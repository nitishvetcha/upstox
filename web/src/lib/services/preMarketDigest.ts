// 08:50 IST pre-market digest: one Telegram briefing per trading day, sent between 08:50 and 09:05 IST.
// Builder is pure; the dispatcher claims the day in the alert store first, so a restart never sends it twice.
import { CANDLE_VIX_MAX } from "../lab/candleRegime.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { dailyRisk } from "../execution/guardState.ts";
import { istMinutes, isTradingDay, istToday } from "../time.ts";
import { INDEX_LOT_SIZES } from "./indexLotSizes.ts";
import { escapeTelegramHtml, forgetAlert, rememberAlert, wasAlertRemembered } from "./notificationService.ts";

export const DIGEST_START_MIN = 8 * 60 + 50; // 08:50 IST, inclusive
export const DIGEST_END_MIN = 9 * 60 + 5; // 09:05 IST, exclusive
export const DIGEST_MAX_LOSS_RS = 5000; // the daily breaker cap (guardState DEFAULT_GUARD)
export const GUARDED_INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY"] as const;

// Same gate the 5m Candle Lab uses. An unknown VIX is reported as unknown, never as a green reading.
export function vixRegime(vix: number | null): string {
  if (vix === null || !Number.isFinite(vix)) return "UNKNOWN: 5m Candle Lab gate cannot be confirmed today";
  return vix <= CANDLE_VIX_MAX
    ? `${vix.toFixed(2)} · ACTIVE (at or below ${CANDLE_VIX_MAX})`
    : `${vix.toFixed(2)} · GATED: 5m Candle Lab stands down (above ${CANDLE_VIX_MAX})`;
}

export interface DigestInput {
  day: string;
  vix: number | null;
  headroomRs: number | null; // null when the breaker state is unknown
  lockedOut: boolean | null;
  cautionSymbols: readonly string[]; // held or watchlisted /long-term stocks with a corporate event today
}

export function buildPreMarketDigest(i: DigestInput): string {
  const lots = GUARDED_INDEXES.map((x) => `${x} ${INDEX_LOT_SIZES[x]}`).join(" · ");
  const headroom = i.lockedOut === true
    ? "LOCKED OUT for today (breaker tripped)"
    : i.headroomRs === null ? "unknown" : `₹${Math.max(0, Math.round(i.headroomRs)).toLocaleString("en-IN")} of ₹${DIGEST_MAX_LOSS_RS.toLocaleString("en-IN")}`;
  const caution = i.cautionSymbols.length
    ? i.cautionSymbols.map((s) => escapeTelegramHtml(s)).join(", ")
    : "none";
  return [
    `🌅 <b>PRE-MARKET DIGEST</b> · ${escapeTelegramHtml(i.day)} · 08:50 IST`,
    `<b>1) India VIX:</b> ${escapeTelegramHtml(vixRegime(i.vix))}`,
    `<b>2) Guarded 1-lot lanes:</b> Exec-V1 and Option Runner on ${lots} (manual Upstox only)`,
    `<b>   Daily max-loss headroom:</b> ${escapeTelegramHtml(headroom)}`,
    `<b>3) Long-term caution today:</b> ${caution}`,
  ].join("\n");
}

// True only in the window, on an NSE trading day.
export function inDigestWindow(now: Date): boolean {
  const { minutes } = istMinutes(now);
  return isTradingDay(istToday(now)) && minutes >= DIGEST_START_MIN && minutes < DIGEST_END_MIN;
}

export interface DigestDeps {
  trades: readonly PaperTrade[];
  vix: () => Promise<number | null>;
  cautionSymbols: () => Promise<string[]>;
  send: (text: string) => Promise<boolean>;
}

// Sends the digest once for the day. Returns true only when it was delivered now.
export async function runPreMarketDigest(now: Date, deps: DigestDeps): Promise<boolean> {
  if (!inDigestWindow(now)) return false;
  const day = istToday(now);
  const key = `PREMARKET|${day}`;
  if (wasAlertRemembered(key)) return false;
  rememberAlert(key, now.getTime());
  try {
    const risk = dailyRisk([...deps.trades], now);
    const vix = await deps.vix().catch(() => null);
    const caution = await deps.cautionSymbols().catch(() => []);
    const text = buildPreMarketDigest({
      day,
      vix,
      headroomRs: risk ? risk.headroomRs : null,
      lockedOut: risk ? risk.lockedOut : null,
      cautionSymbols: caution,
    });
    if (await deps.send(text)) return true;
  } catch {
    // Fall through: a failed build or send releases the claim below, so the next tick in the window retries.
  }
  forgetAlert(key);
  return false;
}
