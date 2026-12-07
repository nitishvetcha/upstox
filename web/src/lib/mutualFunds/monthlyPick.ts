// Monthly #1 Mutual Fund Pick: deterministic selection from the curated Direct-Growth watchlist, the Telegram text, and a
// once-per-month send. Only the dedupe key is stored (mf-monthly-YYYY-MM). No NAV series is persisted.
import { istMinutes, istToday } from "../time.ts";
import { durableIo, type DurableIo } from "../services/durableState.ts";
import { explainFund, type FundAnalytics } from "./analytics.ts";
import { optionOf } from "./alternatives.ts";
import { classifyPlan } from "./schemes.ts";

export const MONTHLY_DURABLE = "mf_monthly_markers";
const MONTHLY_KEEP = 6; // keys kept; one per month, so this is more than half a year
const DAY_RANGE: [number, number] = [1, 7]; // the pick goes out in the first week of the IST month
const WINDOW: [number, number] = [9 * 60 + 30, 9 * 60 + 40]; // 09:30 to 09:39 IST, after the market opens

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Direct-Growth funds with at least three years of NAVs, ranked by Consistency Score. Ties: higher 3Y rolling average,
// then the smaller maximum drawdown. Null when nothing qualifies.
export function selectMonthlyTopMutualFund(funds: readonly FundAnalytics[]): FundAnalytics | null {
  const eligible = funds.filter(
    (f) => classifyPlan(f.schemeName) === "DIRECT" && optionOf(f.schemeName) === "GROWTH" && f.historyYears >= 3 && f.consistencyScore !== null && f.cagr3y !== null,
  );
  const rolling = (f: FundAnalytics) => f.rolling3y?.avg ?? -Infinity;
  const drawdown = (f: FundAnalytics) => Math.abs(f.maxDrawdown ?? 1);
  eligible.sort((a, b) => b.consistencyScore! - a.consistencyScore! || rolling(b) - rolling(a) || drawdown(a) - drawdown(b));
  return eligible[0] ?? null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pctOf = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const inr = (v: number) => `₹${Math.round(v).toLocaleString("en-IN")}`;

export function monthLabel(ymd: string): string {
  return `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
}

// The Telegram text for the pick. `peers` feeds the "Why It Is Better" reasons.
export function formatMonthlyPick(pick: FundAnalytics, peers: readonly FundAnalytics[], label: string): string {
  const category = (pick.category ?? "Category not listed").replace(/^(Equity|Hybrid|Other) Scheme - /, "");
  const g3 = pick.gross.find((g) => g.years === 3);
  const lump = g3?.lumpsum ? inr(g3.lumpsum.value) : "n/a";
  const sip = g3?.sip ? `${inr(g3.sip.value)} (Invested ${inr(g3.sip.invested)})` : "n/a";
  return [
    `🏆 <b>Monthly Top Mutual Fund Pick (${label})</b>`,
    ``,
    `<b>Fund:</b> ${esc(pick.schemeName)} (Direct · Growth)`,
    `<b>Category:</b> ${esc(category)} | <b>Score:</b> ${pick.consistencyScore}/100`,
    `<b>Latest NAV:</b> ₹${pick.latestNav?.toFixed(4) ?? "n/a"} (${pick.latestNavDate ?? "n/a"})`,
    ``,
    `<b>Returns &amp; Gross Growth:</b>`,
    `• 1Y: ${pctOf(pick.cagr1y)} | 3Y CAGR: ${pctOf(pick.cagr3y)} | 5Y CAGR: ${pctOf(pick.cagr5y)}`,
    `• ₹1,00,000 One-Time (3Y Gross): ${lump}`,
    `• ₹10,000/mo SIP (3Y Gross): ${sip}`,
    ``,
    `<b>Why It Is Better:</b>`,
    ...explainFund(pick, peers).map((r, i) => `${i + 1}. ${esc(r)}`),
  ].join("\n");
}

// Durable record of sent months: one small map, pruned to the most recent keys.
async function durableHasMonth(key: string, io: DurableIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(MONTHLY_DURABLE);
  // Fail open, as the heartbeat does: an unreadable store does not block the pick; the in-memory key still applies.
  if (!remote.ok) return false;
  return Boolean((remote.value as Record<string, string> | null)?.[key]);
}

async function persistMonthKey(key: string, now: Date, io: DurableIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(MONTHLY_DURABLE);
  if (!remote.ok) return false;
  const all = { ...((remote.value ?? {}) as Record<string, string>), [key]: now.toISOString() };
  const kept = Object.keys(all).sort().slice(-MONTHLY_KEEP);
  return io.save(MONTHLY_DURABLE, Object.fromEntries(kept.map((k) => [k, all[k]!])));
}

// In-memory guard for this process; the durable record covers restarts.
const sentMonths = new Set<string>();
export function resetMonthlyMarkers(): void {
  sentMonths.clear();
}

export interface MonthlyPickDeps {
  loadFunds: () => Promise<FundAnalytics[]>;
  send: (text: string) => Promise<{ success: boolean; error?: string }>;
  io?: DurableIo;
}

// Sends the month's pick once, in the first week of the IST month, inside the window. A failed send is retried on the
// next day's tick, because the month is only marked after the message goes out.
export async function runMonthlyPick(now: Date, deps: MonthlyPickDeps): Promise<{ sent: boolean; reason: string; key?: string }> {
  const ymd = istToday(now);
  const day = Number(ymd.slice(8, 10));
  const { minutes } = istMinutes(now);
  if (day < DAY_RANGE[0] || day > DAY_RANGE[1] || minutes < WINDOW[0] || minutes >= WINDOW[1]) return { sent: false, reason: "OUTSIDE_WINDOW" };

  const key = `mf-monthly-${ymd.slice(0, 7)}`;
  const io = deps.io ?? durableIo;
  if (sentMonths.has(key) || (await durableHasMonth(key, io))) return { sent: false, reason: "ALREADY_SENT_THIS_MONTH", key };

  const funds = await deps.loadFunds();
  const pick = selectMonthlyTopMutualFund(funds);
  if (!pick) return { sent: false, reason: "NO_ELIGIBLE_FUND", key };

  const res = await deps.send(formatMonthlyPick(pick, funds, monthLabel(ymd)));
  if (!res.success) return { sent: false, reason: `SEND_FAILED: ${res.error ?? "unknown"}`, key };
  sentMonths.add(key);
  void persistMonthKey(key, now, io).catch(() => false);
  return { sent: true, reason: "PICK_SENT", key };
}
