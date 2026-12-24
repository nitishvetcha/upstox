// Telegram BUY alert from the same decision the app shows. Runs each minute after the lane alerts, so a pick that was
// WAIT when first seen is sent if it becomes a BUY. One message per contract per day, shared with the signal alert.
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { oneLotRiskLine, type EvaluatedSetup, type LiveDecision } from "../recommendations/decision.ts";
import { LANE_GUIDE } from "../recommendations/exitRule.ts";
import { istToday } from "../time.ts";
import { indexesToCheck } from "./liveDecision.ts";
import { buyAlertKey, escapeTelegramHtml } from "./notificationService.ts";

export function buyMessage(e: EvaluatedSetup, tracked: boolean, perTradeLimitRs?: number): string {
  const s = e.setup;
  const risk = oneLotRiskLine(s, perTradeLimitRs);
  const rs = (n: number | null) => (n === null ? "n/a" : `₹${n.toFixed(2)}`);
  return [
    `<b>${e.verdict.headline}</b>`,
    `<b>${LANE_GUIDE[s.lane].tag}</b>`,
    `<b>${escapeTelegramHtml(s.underlying)} ${s.strike} ${s.optionType}</b> · exp ${escapeTelegramHtml(s.expiry ?? "n/a")}`,
    `<b>Grade:</b> ${escapeTelegramHtml(s.grade)}`,
    `<b>Price now:</b> ${rs(s.ltp)} | <b>Max entry:</b> ${rs(s.maxEntry)} <i>(LIMIT order, do not chase)</i>`,
    `<b>Stop:</b> ${rs(s.stop)}${s.lane === "EXEC_V1" ? ` | <b>Target:</b> ${rs(s.target1)}` : ""}`,
    `<b>1 lot:</b> ${s.lotSize ?? "n/a"} qty`,
    risk ? `${risk.over ? "⚠️ " : ""}${risk.text}` : "",
    `<b>Entry valid until:</b> ${e.validUntil} IST, only at or below max entry`,
    `<b>Exit rule:</b> ${LANE_GUIDE[s.lane].exit}`,
    tracked ? "" : "<i>No exit alert will follow: the app has no paper trade open on this contract. Set your stop now.</i>",
    "<i>Strategy not proven profitable yet. You place and manage the order yourself.</i>",
  ].filter(Boolean).join("\n");
}

export interface BuyAlertDeps {
  now: Date;
  opportunities: PaperOpportunity[];
  trades: PaperTrade[];
  decision(indexes: string[]): Promise<LiveDecision>;
  claim(key: string): boolean;
  release(key: string): void;
  // The BUY went out for a contract with an open paper trade: its exit alert must follow.
  markAnnounced(trade: PaperTrade): void;
  send(text: string): Promise<boolean>;
}

const matches = (t: PaperTrade, e: EvaluatedSetup) => {
  const leg = t.legs[0];
  const lane = t.strategyProfile === "lab-options-runner" ? "OPTION_RUNNER" : !t.strategyProfile || t.strategyProfile === "exec-v1" ? "EXEC_V1" : null;
  return t.status === "OPEN" && t.legs.length === 1 && lane === e.setup.lane && String(t.index).toUpperCase() === e.setup.underlying
    && leg.strike === e.setup.strike && leg.type === e.setup.optionType && t.expiry === e.setup.expiry;
};

export async function dispatchBuyAlert(deps: BuyAlertDeps): Promise<number> {
  const indexes = indexesToCheck(deps.opportunities, deps.now);
  if (indexes.length === 0) return 0;
  const d = await deps.decision(indexes);
  if (d.state !== "BUY" || !d.pick) return 0;
  const s = d.pick.setup;
  const trades = deps.trades.filter((t) => matches(t, d.pick!));
  const key = buyAlertKey(s.underlying, s.strike, s.optionType, s.expiry, istToday(deps.now));
  // The lane's own entry alert already announced this trade.
  if (trades.some((t) => t.entryAlertStatus === "SENT")) return 0;
  if (!deps.claim(key)) {
    for (const t of trades) deps.markAnnounced(t); // the signal alert sent this contract, so its exit must be sent too
    return 0;
  }
  const ok = await deps.send(buyMessage(d.pick, trades.length > 0, d.perTradeLimitRs)).catch(() => false);
  if (!ok) {
    deps.release(key);
    return 0;
  }
  for (const t of trades) deps.markAnnounced(t);
  return 1;
}
