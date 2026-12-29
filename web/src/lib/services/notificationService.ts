// Real-Time Notification Service — Telegram & Discord Bot Dispatcher.
// Provides instantaneous alerts for high-conviction signals (Grade A / A+)
// and lifecycle milestones (Target Hit, Stop Hit, Trailing Stop).
// Fail-safe, non-blocking, and deduplicated.

import { LANE_GUIDE } from "../recommendations/exitRule.ts";
import { actionVerdict, realMoneyEligibility, type VerdictLane } from "../recommendations/actionVerdict.ts";
import { entryTimeBlock } from "../recommendations/entryGate.ts";
import { gradeCandidate } from "../recommendations/grade.ts";
import { rationaleLine, tradingDaysUntil } from "../recommendations/rationale.ts";
import { resolveIndexLot } from "./indexLotSizes.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import type { ContractOpportunity, OpportunityGrade } from "../engine/opportunityEngine.ts";
import { getTradingViewChartUrl } from "../tradingView.ts";
import { evaluateAlertGuard } from "./alertGuard.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { istToday } from "../time.ts";
import { durableIo, type DurableIo } from "./durableState.ts";
import { isPositionalStrategy } from "./trackedPicksStore.ts";
import { labCardMoney } from "../lab/cardMoney.ts";
import { isLabProfile, isAlertLabProfile } from "../lab/profiles.ts";
import { roundTripDeliveryCharges } from "../stockV2/risk.ts";

export interface NotificationConfig {
  enabled: boolean;
  minGrade: "A+" | "A" | "B";
  allowedUnderlyings: string[];
  telegramBotToken?: string;
  telegramChatId?: string;
  discordWebhookUrl?: string;
}

export interface DispatchResult {
  alerted: boolean;
  telegram: boolean;
  discord: boolean;
  reason?: string;
  error?: string;
}

// In-memory alert deduplication cache: key -> timestamp (epoch ms)
const alertCache = new Map<string, number>();
const MCX_SYMBOLS = new Set(["CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"]);
const ALERT_RETENTION_MS = 24 * 60 * 60 * 1000; // longer than the 30m entry window: exit alerts are checked with no window
const ALERT_CACHE_MAX = 1000;

export function rememberAlert(key: string, at: number): void {
  for (const [k, t] of alertCache) if (at - t > ALERT_RETENTION_MS) alertCache.delete(k);
  alertCache.delete(key);
  alertCache.set(key, at);
  while (alertCache.size > ALERT_CACHE_MAX) alertCache.delete(alertCache.keys().next().value as string);
  schedulePersist();
}

export function wasAlertRemembered(key: string): boolean {
  return alertCache.has(key);
}

// Releases a claim whose send failed, so the next cycle retries it.
export function forgetAlert(key: string): void {
  alertCache.delete(key);
}

// ── Durable copy of the dedup keys (survives a redeploy inside a window). The in-memory cache always decides;
// durable reads and writes only add to it, so an unreachable database never blocks an alert.
export const ALERT_KEYS_DURABLE = "telegram_alert_keys";
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistAlertKeys().catch(() => false);
  }, 2_000);
  persistTimer.unref?.();
}

// Union with the stored keys (newest timestamp wins), pruned to 24 hours and to the cache bound.
export async function persistAlertKeys(io: DurableIo = durableIo, now = Date.now()): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(ALERT_KEYS_DURABLE);
  if (!remote.ok) return false;
  const merged = new Map<string, number>();
  for (const [k, t] of Object.entries((remote.value ?? {}) as Record<string, number>)) {
    if (typeof t === "number" && now - t <= ALERT_RETENTION_MS) merged.set(k, t);
  }
  for (const [k, t] of alertCache) if (now - t <= ALERT_RETENTION_MS) merged.set(k, Math.max(merged.get(k) ?? 0, t));
  const kept = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, ALERT_CACHE_MAX);
  return io.save(ALERT_KEYS_DURABLE, Object.fromEntries(kept));
}

// Boot-time restore: add stored keys the process does not know yet. Returns how many were added.
export async function hydrateAlertKeys(io: DurableIo = durableIo, now = Date.now()): Promise<number> {
  if (!io.enabled()) return 0;
  const remote = await io.load(ALERT_KEYS_DURABLE);
  if (!remote.ok) return 0;
  let added = 0;
  for (const [k, t] of Object.entries((remote.value ?? {}) as Record<string, number>)) {
    if (typeof t !== "number" || now - t > ALERT_RETENTION_MS) continue;
    if ((alertCache.get(k) ?? 0) < t) {
      alertCache.set(k, t);
      added++;
    }
  }
  return added;
}

export function alertCacheSize(): number {
  return alertCache.size;
}

export function clearAlertCache(): void {
  alertCache.clear();
}

/** Reads notification settings from environment variables. */
export function getNotificationConfig(): NotificationConfig {
  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID?.trim() || undefined;
  const discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim() || undefined;

  const hasCredentials = Boolean((telegramBotToken && telegramChatId) || discordWebhookUrl);
  const envEnabled = process.env.NOTIFICATION_ENABLED?.toLowerCase();
  const enabled = envEnabled !== undefined ? envEnabled === "true" || envEnabled === "1" : hasCredentials;

  const rawMinGrade = (process.env.NOTIFICATION_MIN_GRADE?.trim().toUpperCase() || "A") as "A+" | "A" | "B";
  const minGrade = rawMinGrade === "A+" || rawMinGrade === "A" || rawMinGrade === "B" ? rawMinGrade : "A";

  const rawAllowed = process.env.NOTIFICATION_ALLOWED_UNDERLYINGS?.trim();
  const allowedUnderlyings =
    rawAllowed !== undefined && rawAllowed !== ""
      ? rawAllowed
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      : ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"];

  return {
    enabled,
    minGrade,
    allowedUnderlyings,
    telegramBotToken,
    telegramChatId,
    discordWebhookUrl,
  };
}

/** Determines if an underlying asset is allowed to fire execution alerts. */
export function isUnderlyingAllowed(underlying: string, allowed: string[]): boolean {
  if (!allowed || allowed.length === 0 || allowed.includes("*") || allowed.includes("ALL")) return true;
  const upper = underlying.toUpperCase().replace(/\s+/g, "");
  return allowed.some((item) => {
    const clean = item.toUpperCase().replace(/\s+/g, "");
    if (clean === upper) return true;
    if (clean === "NIFTY" && (upper === "NIFTY" || upper === "NIFTY50")) return true;
    if (clean === "BANKNIFTY" && (upper === "BANKNIFTY" || upper === "NIFTYBANK")) return true;
    if (clean === "MCX" && (upper.includes("CRUDE") || upper.includes("NATURAL") || upper.includes("MCX"))) return true;
    return false;
  });
}

/** Determines if a candidate grade meets the minimum notification threshold. */
export function isGradeEligible(grade: OpportunityGrade, minGrade: "A+" | "A" | "B"): boolean {
  if (grade === "REJECT" || grade === "C") return false;
  if (minGrade === "A+") return grade === "A+";
  if (minGrade === "A") return grade === "A+" || grade === "A";
  if (minGrade === "B") return grade === "A+" || grade === "A" || grade === "B";
  return false;
}

// Telegram parses the HTML: one stray "<" or "&" in a dynamic value rejects the whole message. Escape every dynamic value.
export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Telegram refuses a message over 4096 characters. Split on line breaks so each line, and the tags on it, stay whole.
export function splitTelegramText(text: string, max = 4000): string[] {
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current !== "") chunks.push(current);
    current = "";
  };
  for (const line of text.split("\n")) {
    if (line.length > max) {
      flush();
      for (let i = 0; i < line.length; i += max) chunks.push(line.slice(i, i + max));
      continue;
    }
    const next = current === "" ? line : `${current}\n${line}`;
    if (next.length > max) {
      flush();
      current = line;
    } else {
      current = next;
    }
  }
  flush();
  return chunks.length > 0 ? chunks : [text];
}

// Every Swing-V1 Mode B message carries this prefix: the pick is research evidence, not a live-validated signal.
export const SWING_RESEARCH_PREFIX = "[RESEARCH ONLY · 2021–2026 PF 0.58 — DO NOT TRADE LIVE]";

// Bid-ask spread bands for an option alert. spreadPct is percent of mid, as the collector stores it.
export function spreadTier(spreadPct: number | null | undefined): string {
  if (spreadPct == null || !Number.isFinite(spreadPct)) return "UNAVAILABLE";
  if (spreadPct <= 2) return "Tight ≤ 2%";
  if (spreadPct <= 5) return "Moderate 2–5%";
  return `Wide > 5% (${spreadPct.toFixed(1)}%)`;
}

// Net rupees for a delivery swing pick after the 2026 delivery schedule, for the whole quantity.
export function swingPostTax(p: { entry: number; stop: number; target: number; qty: number }): { netAtTarget: number; netAtStop: number } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const atTarget = (p.target - p.entry) * p.qty - roundTripDeliveryCharges("LONG", p.entry, p.target, p.qty).total;
  const atStop = (p.stop - p.entry) * p.qty - roundTripDeliveryCharges("LONG", p.entry, p.stop, p.qty).total;
  return { netAtTarget: r2(atTarget), netAtStop: r2(atStop) };
}

// Signed rupees for a Telegram line: "+₹1,234" or "−₹567".
export function signedRupees(n: number): string {
  return `${n < 0 ? "−" : "+"}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;
}

// One Bot API call. Telegram answers 429 with the seconds to wait: pause that long (at most 5 s) and retry once.
async function postTelegram(token: string, payload: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const send = () => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(6000),
  });
  try {
    let res = await send();
    if (res.status === 429) {
      const body = (await res.json().catch(() => null)) as { parameters?: { retry_after?: number } } | null;
      const waitSeconds = Math.min(Math.max(body?.parameters?.retry_after ?? 1, 0), 5);
      await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
      res = await send();
    }
    if (!res.ok) return { ok: false, error: `${res.status} (${(await res.text().catch(() => "")).slice(0, 300)})` };
    return { ok: true };
  } catch (err) {
    // The bot token sits in the request URL, so it must never reach an error string or a log.
    return { ok: false, error: (err as Error).message.split(token).join("[token]") };
  }
}

// The alert claim (rememberAlert) is kept when something was delivered. When a configured channel failed, the claim is
// released so the next scan retries the pick. With no channel configured there is nothing to retry, so it stays claimed.
async function settleAlert(key: string, cfg: NotificationConfig, delivered: boolean, error?: string): Promise<void> {
  if (delivered) {
    void persistAlertKeys().catch(() => false); // started now, not awaited: a slow or unreachable database must not hold up the caller
    return;
  }
  if ((cfg.telegramBotToken && cfg.telegramChatId) || cfg.discordWebhookUrl) {
    alertCache.delete(key);
    logEvent("error", "alert_not_delivered", { key, error: (error ?? "").slice(0, 300) });
  }
}

/** Sends an HTML-formatted message to Telegram Bot API. Supports single ID, group ID, or comma-separated recipient IDs, and optional inline keyboard. */
export async function sendTelegramMessage(
  text: string,
  config?: Partial<NotificationConfig>,
  replyMarkup?: unknown,
): Promise<{ success: boolean; error?: string }> {
  const fullConfig = { ...getNotificationConfig(), ...config };
  const token = fullConfig.telegramBotToken;
  const rawChatId = fullConfig.telegramChatId;

  if (!token || !rawChatId) {
    return { success: false, error: "Telegram bot token or chat ID not configured" };
  }

  const chatIds = rawChatId
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (chatIds.length === 0) {
    return { success: false, error: "No valid Telegram chat IDs configured" };
  }

  let anySuccess = false;
  const errors: string[] = [];
  const chunks = splitTelegramText(text);

  for (const chatId of chatIds) {
    let delivered = true;
    for (const [i, chunk] of chunks.entries()) {
      const payload: Record<string, unknown> = { chat_id: chatId, text: chunk, parse_mode: "HTML", disable_web_page_preview: true };
      // The keyboard sits under the whole message, so it goes on the last part of a split message.
      if (replyMarkup && i === chunks.length - 1) payload.reply_markup = replyMarkup;
      const result = await postTelegram(token, payload);
      if (!result.ok) {
        errors.push(`Chat ${chatId}: ${result.error}`);
        delivered = false;
        break;
      }
    }
    if (delivered) anySuccess = true;
  }

  if (!anySuccess) {
    logEvent("error", "telegram_send_failed", { error: errors.join("; ").slice(0, 300) });
    return { success: false, error: errors.join("; ") };
  }

  return { success: true };
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedPayload {
  title: string;
  description?: string;
  color?: number; // integer hex color
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

/** Sends a rich embed payload to a Discord Webhook. */
export async function sendDiscordWebhook(
  embed: DiscordEmbedPayload,
  config?: Partial<NotificationConfig>,
): Promise<{ success: boolean; error?: string }> {
  const fullConfig = { ...getNotificationConfig(), ...config };
  const webhookUrl = fullConfig.discordWebhookUrl;

  if (!webhookUrl) {
    return { success: false, error: "Discord webhook URL not configured" };
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "Upstox Options Terminal",
        embeds: [{
          ...embed,
          timestamp: embed.timestamp || new Date().toISOString(),
          footer: embed.footer || { text: "Upstox Analyzer · Autonomous Engine v20.2" },
        }],
      }),
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      return { success: false, error: `Discord Webhook error ${res.status}: ${errBody}` };
    }

    return { success: true };
  } catch (err) {
    return { success: false, error: `Discord network error: ${(err as Error).message}` };
  }
}

/** Formats and broadcasts a new high-conviction opportunity signal. */
// Today's daily lockout from the paper ledger. Null when unreadable, and the verdict treats null as blocked.
async function dailyLockedOutNow(now: Date): Promise<boolean | null> {
  try {
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { dailyRiskWithManual } = await import("../execution/guardState.ts");
    return dailyRiskWithManual(getPaperTradingEngine().getTrades(), now)?.lockedOut ?? null;
  } catch {
    return null;
  }
}

// One Telegram BUY per contract per day: a repeat scan at a new price, or the minute check in buyAlerts.ts, must not send it again.
export const buyAlertKey = (underlying: string, strike: number | string, type: string, expiry: string | null | undefined, day: string) =>
  `TG_BUY|${underlying.toUpperCase()}|${strike}|${type}|${expiry ?? ""}|${day}`;

export async function notifyOpportunitySignal(
  item: PaperOpportunity | ContractOpportunity,
  context?: {
    underlying?: string;
    lotSize?: number;
    accountCapital?: number;
    signalAt?: string | null;
    liveLtp?: number | null;
    // Set only by callers whose option chain passed evaluateVerifiedOptions. Anything else is never alerted.
    verifiedChain?: boolean;
    // Lab lane that produced the signal, when it is one. Disabled lanes never alert.
    labProfile?: string;
    execV1Block?: string | null; // why Exec-V1's own final check refuses this setup
  },
): Promise<DispatchResult> {
  const cfg = getNotificationConfig();
  if (!cfg.enabled) {
    return { alerted: false, telegram: false, discord: false, reason: "Notifications disabled" };
  }
  if (context?.verifiedChain !== true) {
    return { alerted: false, telegram: false, discord: false, reason: "Option chain not verified: no alert" };
  }
  const lab = context.labProfile;
  if (lab !== undefined && (!isLabProfile(lab) || !isAlertLabProfile(lab))) {
    return { alerted: false, telegram: false, discord: false, reason: `Lane ${lab} is disabled or unknown for live alerts` };
  }

  const underlying = context?.underlying || item.underlying || "NIFTY";
  if (!isUnderlyingAllowed(underlying, cfg.allowedUnderlyings)) {
    return {
      alerted: false,
      telegram: false,
      discord: false,
      reason: `Underlying ${underlying} not in allowed list (${cfg.allowedUnderlyings.join(", ")})`,
    };
  }

  if (!isGradeEligible(item.grade, cfg.minGrade)) {
    return { alerted: false, telegram: false, discord: false, reason: `Grade ${item.grade} below min ${cfg.minGrade}` };
  }

  const strike = "strike" in item && item.strike != null ? item.strike : "STOCK";
  const optType = "optionType" in item && item.optionType != null ? item.optionType : item.direction;
  const now = Date.now();

  // Per-pick dedup: one alert per pick ID, no global time throttle. Items without an ID (scheduled scans) dedupe per contract per IST day.
  const istDay = istToday(new Date(now));
  const pickKey =
    "id" in item && typeof item.id === "string"
      ? `PICK|${item.id}`
      : `SIGNAL|${underlying}|${strike}|${optType}|${"expiry" in item ? item.expiry : ""}|${istDay}`;
  if (alertCache.has(pickKey)) {
    return { alerted: false, telegram: false, discord: false, reason: "Already alerted for this pick" };
  }

  // Pre-send guard: stale quote or premium already through Target 1 / Stop.
  const guard = evaluateAlertGuard({
    signalAtMs: context?.signalAt ? Date.parse(context.signalAt) : now,
    nowMs: now,
    direction: "strategyType" in item && item.strategyType ? item.strategyType : (optType === "CE" ? "LONG_CALL" : "LONG_PUT"),
    target1: item.target1,
    stop: item.stop,
    liveLtp: context?.liveLtp ?? null,
  });
  if (!guard.ok) {
    logEvent("warn", "alert_suppressed", { pickKey, code: guard.code, detail: guard.detail, underlying });
    return { alerted: false, telegram: false, discord: false, reason: `${guard.code}: ${guard.detail}` };
  }

  rememberAlert(pickKey, now);

  const fmtIst = (ms: number) =>
    new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) + " IST";
  const signalTimeIst = fmtIst(context?.signalAt ? Date.parse(context.signalAt) : now);
  const alertSentIst = fmtIst(now);

  const thetaExitTime =
    new Date(now + 45 * 60 * 1000).toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }) + " IST";

  const score = "opportunityScore" in item ? item.opportunityScore : item.score;
  const strategy = item.strategyType || (optType === "CE" ? "LONG_CALL" : "LONG_PUT");
  const entry = item.entry;
  const stop = item.stop;
  const t1 = item.target1;
  const t2 = item.target2;
  const rr = "rr" in item ? item.rr : ("rrTarget1" in item ? item.rrTarget1 : 1.5);
  const lotSize = resolveIndexLot(context?.lotSize, underlying) ?? 65;
  const riskPerUnit = Math.max(Math.abs(entry - stop), 0.01);
  const riskPerLot = Math.round(riskPerUnit * lotSize);
  const capitalPerLot = Math.round(entry * lotSize);

  const isBullish = ("direction" in item && item.direction === "BULLISH") || optType === "CE";
  const emoji = isBullish ? "🟢" : "🔴";
  const gradeBadge = item.grade === "A+" ? "⭐ GRADE A+" : `GRADE ${item.grade}`;

  // Dynamic text is escaped for the Telegram HTML parser only. The Discord embed below is plain markdown.
  const tgUnderlying = escapeTelegramHtml(underlying);
  const tgStrategy = escapeTelegramHtml(String(strategy));
  const tgChartUrl = escapeTelegramHtml(getTradingViewChartUrl(underlying, "15"));

  // 1. Telegram HTML format. Money is per 1 lot after the charge schedule. An unknown lot size shows a dash, never a guess.
  const knownLot = resolveIndexLot(context?.lotSize, underlying);
  const money = labCardMoney({ entry, stop, target1: t1, lotSize: knownLot });
  const fmtRs = (n: number | null) => (n === null ? "—" : signedRupees(n));
  const maxEntryText = money.maxEntry === null ? "—" : `₹${money.maxEntry.toFixed(1)}`;
  const capitalText = knownLot ? `₹${Math.round(entry * knownLot).toLocaleString("en-IN")}` : "—";
  const signalMs = context?.signalAt ? Date.parse(context.signalAt) : NaN;
  const quoteAge = Number.isFinite(signalMs) ? `Live: ${Math.max(0, Math.round((now - signalMs) / 1000))}s ago` : "UNAVAILABLE";
  const spread = "spread" in item ? item.spread : null;
  // Verdict first. The price is the signal-time limit (the card's own entry), and the lockout is read from the ledger.
  const lane: VerdictLane = MCX_SYMBOLS.has(underlying.toUpperCase()) ? "MCX"
    : /SPREAD/i.test(String(strategy)) ? "MULTI_LEG"
    : context?.labProfile === "lab-options-runner" ? "OPTION_RUNNER"
    : context?.labProfile ? "CANDLE_5M"
    : "EXEC_V1";
  const fill = gradeCandidate({ entry_spread_pct: typeof spread === "number" ? spread : null, entry_quote_age_ms: Number.isFinite(signalMs) ? now - signalMs : null });
  const verdict = actionVerdict({
    lane,
    underlying,
    conviction: item.grade,
    fill,
    ltp: entry,
    maxEntry: money.maxEntry,
    lockedOut: await dailyLockedOutNow(new Date(now)),
    gateBlock: lane === "EXEC_V1" || lane === "OPTION_RUNNER" ? entryTimeBlock(lane, "expiry" in item ? item.expiry : null, new Date(now)) ?? context?.execV1Block ?? null : null,
  });
  // Green or blue on a real-money lane (Exec-V1, Option Runner on the live indexes): the guarded 1-lot label. Anything else keeps the paper header.
  const guarded = verdict.sendTelegram && realMoneyEligibility(lane, underlying).eligible;
  const subHeader = guarded ? "[GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]" : "[PAPER VALIDATION — DO NOT TRADE LIVE]";
  // Only these lanes have a guide; other lab lanes, spreads and MCX keep the 45-minute text (Discord only).
  const guide = lane === "EXEC_V1" || lane === "OPTION_RUNNER" ? LANE_GUIDE[lane]
    : context?.labProfile === "lab-candle-5m" ? LANE_GUIDE.CANDLE_5M : null;
  const exitText = guide && lane !== "EXEC_V1" ? guide.exit : `45m Theta time-stop (Exit by ${thetaExitTime} if T1 not reached).`;
  const tgHtml = [
    `<b>${verdict.headline}</b>`,
    guide ? `<b>${guide.tag}</b>` : "",
    `${guarded ? "🟢" : "🧪"} <b>${subHeader}</b>`,
    `<b>${emoji} ${gradeBadge} SIGNAL · ${tgUnderlying}</b>`,
    `<b>Lane:</b> ${escapeTelegramHtml(context?.labProfile ?? "Exec-V1")} (<code>${tgStrategy}</code>)`,
    `<b>Segment:</b> ${MCX_SYMBOLS.has(underlying.toUpperCase()) ? "MCX Commodity" : "NSE Index F&amp;O"}`,
    `<b>Contract:</b> ${tgUnderlying} ${strike} ${escapeTelegramHtml(String(optType))}`,
    `<b>Signal Time:</b> ${signalTimeIst} | <b>Alert Sent:</b> ${alertSentIst}`,
    `<b>Quote:</b> ${quoteAge} | <b>Spread:</b> ${spreadTier(spread)}`,
    `<b>Score:</b> ${score}/100 | <b>Confidence:</b> ${item.confidence}%`,
    ``,
    `📊 <b>Trade plan (${knownLot ? `1 lot = ${knownLot} qty` : "lot size unknown"}):</b>`,
    `• <b>Entry:</b> ₹${entry.toFixed(1)} <i>(LIMIT ONLY)</i>`,
    `• <b>Max entry (do not chase):</b> ${maxEntryText}`,
    `• <b>Stop Loss:</b> ₹${stop.toFixed(1)}`,
    `• <b>Target 1:</b> ₹${t1.toFixed(1)} (R:R ${rr.toFixed(2)}x)`,
    `• <b>Target 2:</b> ₹${t2.toFixed(1)}`,
    `• <b>Net ₹ at Target 1:</b> ${fmtRs(money.netAtTarget1)} <i>(after 2026 charges)</i>`,
    `• <b>Net ₹ at Stop:</b> ${fmtRs(money.netAtStop)} <i>(after 2026 charges)</i>`,
    `• <b>Capital per lot:</b> ${capitalText}`,
    `<i>${escapeTelegramHtml(rationaleLine({
      conviction: item.grade,
      fill,
      spreadPct: typeof spread === "number" ? spread : null,
      quoteAgeMs: Number.isFinite(signalMs) ? now - signalMs : null,
      netRr: money.netAtTarget1 !== null && money.netAtStop !== null && money.netAtStop < 0 ? money.netAtTarget1 / -money.netAtStop : null,
      dte: "expiry" in item && typeof item.expiry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.expiry) ? tradingDaysUntil(istToday(new Date(now)), item.expiry) : null,
      rvol: null,
      trendAligned: null,
    }))}</i>`,
    ``,
    `🛡 <b>Rules:</b>`,
    `• Place LIMIT order at ₹${entry.toFixed(1)}. No market orders.`,
    lane === "EXEC_V1" ? `• <b>45m Theta Stop:</b> Exit by ${thetaExitTime} if T1 not reached.` : "",
    guide ? `• <b>Exit rule:</b> ${guide.exit}` : "",
    item.reasons && item.reasons.length > 0 ? `• <i>${escapeTelegramHtml(item.reasons.slice(0, 2).join(" · "))}</i>` : "",
    ``,
    `📈 <b>Chart:</b> <a href="${tgChartUrl}">TradingView Live ${tgUnderlying}</a>`,
  ].filter(Boolean).join("\n");

  // 2. Discord Embed format
  const discordColor = isBullish ? 0x10b981 : 0xef4444; // Green / Red
  const discordEmbed: DiscordEmbedPayload = {
    title: `${guide ? `${guide.tag} | ` : ""}${guarded ? "🟢" : "🧪"} ${subHeader} ${emoji} ${gradeBadge} SIGNAL: ${underlying} ${strike} ${optType}`,
    description: `High-conviction ${strategy} candidate generated by Opportunity Engine.`,
    color: discordColor,
    fields: [
      { name: "Opportunity Score", value: `**${score}/100** (${item.confidence}% Confidence)`, inline: true },
      { name: "R:R Quality", value: `**${rr.toFixed(2)}x** Risk/Reward`, inline: true },
      { name: "Strategy Type", value: `\`${strategy}\``, inline: true },
      { name: "Entry (Limit)", value: `₹${entry.toFixed(1)}`, inline: true },
      { name: "Stop Loss", value: `₹${stop.toFixed(1)}`, inline: true },
      { name: "Targets (T1 / T2)", value: `₹${t1.toFixed(1)} / ₹${t2.toFixed(1)}`, inline: true },
      { name: "Risk per Lot", value: `₹${riskPerLot.toLocaleString("en-IN")}`, inline: true },
      { name: "Capital per Lot", value: `₹${capitalPerLot.toLocaleString("en-IN")}`, inline: true },
      { name: "TradingView Chart", value: `[Open ${underlying} Chart](${getTradingViewChartUrl(underlying, "15")})`, inline: true },
      { name: "Mandatory Safeguard", value: `Zero slippage: Exchange LIMIT only. ${exitText}`, inline: false },
    ],
  };

  if (item.reasons && item.reasons.length > 0) {
    discordEmbed.fields?.push({
      name: "Top Catalysts",
      value: item.reasons.slice(0, 3).map((r) => `• ${r}`).join("\n"),
      inline: false,
    });
  }

  // Interactive Telegram Inline Keyboard (self-contained tracking data < 45 bytes, well within 64-byte Telegram limit)
  // POS marks a multi-session pick (lab runner, Swing-V1) so the intraday sweep never archives it.
  const posSuffix = isPositionalStrategy(strategy) ? ":POS" : "";
  const selfContainedTrackData = `track:${underlying}:${strike}:${optType}:${Math.round(entry)}:${Math.round(stop)}:${Math.round(t1)}:${Math.round(t2)}${posSuffix}`;
  const tvUrl = getTradingViewChartUrl(underlying, "15");

  const inlineKeyboard = {
    inline_keyboard: [
      [
        { text: "📌 Save & Track Option", callback_data: selfContainedTrackData },
        { text: "📈 TradingView Chart", url: tvUrl },
      ],
      [
        { text: "📊 View Tracked Picks", callback_data: "cmd:picks" },
      ],
    ],
  };

  // Dispatch in parallel. Telegram carries only an actionable BUY; WAIT, paper and blocked states stay off it (Discord unchanged).
  // A held-back send carries no error, so the claim stays set; buyAlerts.ts sends the contract if it becomes a BUY later.
  const buyKey = buyAlertKey(underlying, strike, String(optType), "expiry" in item ? item.expiry : null, istDay);
  const tgAllowed = verdict.buy === true && !alertCache.has(buyKey);
  if (tgAllowed) rememberAlert(buyKey, now);
  const [tgRes, dcRes] = await Promise.all([
    tgAllowed ? sendTelegramMessage(tgHtml, cfg, inlineKeyboard) : Promise.resolve({ success: false, error: undefined }),
    sendDiscordWebhook(discordEmbed, cfg),
  ]);
  if (tgAllowed && !tgRes.success) alertCache.delete(buyKey);
  const delivered = tgRes.success || dcRes.success;
  await settleAlert(pickKey, cfg, delivered, tgRes.error || dcRes.error);

  return {
    alerted: delivered,
    telegram: tgRes.success,
    discord: dcRes.success,
    error: tgRes.error || dcRes.error,
  };
}

/** Formats and broadcasts trade lifecycle events (Target Hit, Stop Loss Hit). */
export async function notifyTradeExit(
  opp: PaperOpportunity,
  exitReason: string,
  realizedPnl: number,
  realizedR: number,
): Promise<DispatchResult> {
  const cfg = getNotificationConfig();
  if (!cfg.enabled) {
    return { alerted: false, telegram: false, discord: false, reason: "Notifications disabled" };
  }

  if (!isUnderlyingAllowed(opp.underlying, cfg.allowedUnderlyings)) {
    return {
      alerted: false,
      telegram: false,
      discord: false,
      reason: `Underlying ${opp.underlying} not in allowed list (${cfg.allowedUnderlyings.join(", ")})`,
    };
  }

  const dedupKey = `EXIT|${opp.id}|${exitReason}`;
  if (alertCache.has(dedupKey)) {
    return { alerted: false, telegram: false, discord: false, reason: "Already alerted exit" };
  }
  rememberAlert(dedupKey, Date.now());

  const isWin = realizedR > 0;
  const emoji = isWin ? "🏆" : "🛑";
  const titleText = isWin
    ? `PROFIT TARGET HIT: ${opp.underlying} ${opp.strike || ""} ${opp.optionType || ""}`
    : `POSITION CLOSED: ${opp.underlying} ${opp.strike || ""} ${opp.optionType || ""}`;

  // Paper exits go to Discord only: Telegram carries actionable alerts, and a closed paper trade is not one.
  const discordColor = isWin ? 0x10b981 : 0xef4444;
  const discordEmbed: DiscordEmbedPayload = {
    title: `${emoji} ${titleText}`,
    description: `Paper trade reached lifecycle completion: **${exitReason}**`,
    color: discordColor,
    fields: [
      { name: "Realized P&L", value: `${realizedPnl >= 0 ? "+" : ""}₹${realizedPnl.toFixed(1)} / unit`, inline: true },
      { name: "Realized R", value: `**${realizedR >= 0 ? "+" : ""}${realizedR.toFixed(2)}R**`, inline: true },
      { name: "Exit Price", value: `₹${(opp.exitPrice ?? opp.lastLivePrice ?? 0).toFixed(1)}`, inline: true },
    ],
  };

  const dcRes = await sendDiscordWebhook(discordEmbed, cfg);
  await settleAlert(dedupKey, cfg, dcRes.success, dcRes.error);

  return {
    alerted: dcRes.success,
    telegram: false,
    discord: dcRes.success,
    error: dcRes.error,
  };
}

/** Sends a test ping to verify connectivity. */
export async function sendTestNotification(
  overrideConfig?: Partial<NotificationConfig>,
): Promise<{
  telegram: { configured: boolean; success: boolean; error?: string };
  discord: { configured: boolean; success: boolean; error?: string };
}> {
  const cfg = { ...getNotificationConfig(), ...overrideConfig };
  const timestamp = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) + " IST";

  const tgText = [
    `🔔 <b>Upstox Options Terminal — Test Ping</b>`,
    `Your Telegram notification channel is active and verified!`,
    `<b>Scanned Time:</b> ${timestamp}`,
    `<b>Alert Threshold:</b> Grade ${cfg.minGrade}+ only`,
  ].join("\n");

  const discordEmbed: DiscordEmbedPayload = {
    title: "🔔 Upstox Options Terminal — Test Ping",
    description: "Your Discord webhook channel is active and ready to receive real-time signals.",
    color: 0x38bdf8, // Sky blue
    fields: [
      { name: "Time", value: timestamp, inline: true },
      { name: "Minimum Grade", value: `Grade ${cfg.minGrade}+`, inline: true },
      { name: "Status", value: "Verified ✓", inline: true },
    ],
  };

  const [tgRes, dcRes] = await Promise.all([
    cfg.telegramBotToken && cfg.telegramChatId
      ? sendTelegramMessage(tgText, cfg)
      : Promise.resolve({ success: false, error: "Not configured" }),
    cfg.discordWebhookUrl
      ? sendDiscordWebhook(discordEmbed, cfg)
      : Promise.resolve({ success: false, error: "Not configured" }),
  ]);

  return {
    telegram: {
      configured: Boolean(cfg.telegramBotToken && cfg.telegramChatId),
      success: tgRes.success,
      error: tgRes.error,
    },
    discord: {
      configured: Boolean(cfg.discordWebhookUrl),
      success: dcRes.success,
      error: dcRes.error,
    },
  };
}

/** Sends a dedicated Telegram alert for today's #1 Swing-V1 Mode B (₹10k) pick. */
export async function sendSwingPickAlert(pick: {
  symbol: string;
  setupType: "BREAKOUT" | "PULLBACK";
  signalDate: string;
  referenceEntry: number;
  qty: number;
  stopLoss: number;
  stopPct: number;
  target: number;
  breakevenTrigger: number;
  maxExitDate: string;
  rsVsNiftyPct: number;
  volumeRatio: number;
  quoteStatus?: "LIVE" | "STALE" | "UNAVAILABLE";
  priceGapGuard?: "PASS" | "FAILED";
}): Promise<{ ok: boolean; error?: string }> {
  const cfg = getNotificationConfig();
  // Fail closed: a pick with an unadjusted price gap in its bars is never sent (not even labelled).
  if (pick.priceGapGuard === "FAILED") {
    return { ok: false, error: "Blocked: price-gap guard FAILED" };
  }

  // Per-pick dedup: one swing alert per symbol and signal date.
  const swingKey = `PICK|SWING|${pick.symbol}|${pick.signalDate}`;
  if (alertCache.has(swingKey)) {
    return { ok: false, error: "Already alerted for this pick" };
  }
  const sentAt = Date.now();
  rememberAlert(swingKey, sentAt);
  const alertSentIst = new Date(sentAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) + " IST";

  const { netAtTarget, netAtStop } = swingPostTax({ entry: pick.referenceEntry, stop: pick.stopLoss, target: pick.target, qty: pick.qty });
  // Discord only: a research-only pick is not actionable, so it stays off Telegram.
  const embed: DiscordEmbedPayload = {
    title: SWING_RESEARCH_PREFIX,
    description: [
      `**Swing-V1 Mode B · ${pick.symbol}** (${pick.setupType}) · ₹10k delivery`,
      `**Signal date:** ${pick.signalDate} | **Alert sent:** ${alertSentIst}`,
      `**Segment:** NSE Equity (Delivery)`,
      `**Entry ref (next-day open):** ₹${pick.referenceEntry.toFixed(2)}`,
      `**Qty:** ${pick.qty} shares (₹${Math.round(pick.qty * pick.referenceEntry).toLocaleString("en-IN")})`,
      `**Stop:** ₹${pick.stopLoss.toFixed(2)} (−${pick.stopPct.toFixed(2)}%)`,
      `**Target:** ₹${pick.target.toFixed(2)}`,
      `**Net ₹ at Target:** ${signedRupees(netAtTarget)} (after 2026 delivery charges)`,
      `**Net ₹ at Stop:** ${signedRupees(netAtStop)} (after 2026 delivery charges)`,
      `**Breakeven trigger (+1.5R):** ₹${pick.breakevenTrigger.toFixed(2)}`,
      `**15-trading-day max exit:** ${pick.maxExitDate}`,
      `**Quote:** ${pick.quoteStatus ?? "UNAVAILABLE"} | **Price-gap guard:** ${pick.priceGapGuard ?? "NOT CHECKED"}`,
      `**Conviction:** RS vs NIFTY +${pick.rsVsNiftyPct.toFixed(2)}% | Vol ${pick.volumeRatio.toFixed(2)}x`,
    ].join("\n"),
    color: 0x38bdf8,
  };

  const res = await sendDiscordWebhook(embed, cfg);
  // A failed send releases the claim, so the 15:45 backup can deliver the same pick.
  await settleAlert(swingKey, cfg, res.success, res.error);
  return { ok: res.success, error: res.error };
}

/** Sends a compact 15:40 IST Daily Wrap heartbeat when Swing-V1 returns NO_SETUP. */
export async function sendDailyWrapHeartbeat(_params: {
  dateIst: string;
  swingStatus: string;
  // Omitted unless the caller counted them: a guessed count would read as a fact.
  paperOptionsCount?: number;
}): Promise<{ ok: boolean; error?: string }> {
  // Not sent to Telegram: a NO_SETUP day is not actionable. Returns ok so the swing scan records the verdict and does not retry.
  return { ok: true };
}
