// Monthly Mutual Fund Picks: two deterministic picks from the curated Direct-Growth watchlist, the Telegram text, and a
// once-per-month send. Only the dedupe key is stored (mf-monthly-YYYY-MM). No NAV series is persisted.
import { istMinutes, istToday } from "../time.ts";
import { durableIo, type DurableIo } from "../services/durableState.ts";
import { explainFund, type FundAnalytics } from "./analytics.ts";
import { optionOf } from "./alternatives.ts";
import { describeCutoff, navCutoffStatus, type NavCutoff } from "./nav.ts";
import { classifyPlan, MF_WATCHLIST, WHY_CONSERVATIVE_PICK, WHY_EQUITY_PICK, type MfCategory } from "./schemes.ts";

export const MONTHLY_DURABLE = "mf_monthly_markers";
const MONTHLY_KEEP = 6; // keys kept; one per month, so this is more than half a year
const DAY_RANGE: [number, number] = [1, 7]; // the picks go out in the first week of the IST month
const WINDOW: [number, number] = [9 * 60 + 30, 9 * 60 + 40]; // 09:30 to 09:39 IST, after the market opens

const EQUITY_BUCKETS: readonly MfCategory[] = ["FLEXI_CAP", "NIFTY_50", "MID_CAP", "SMALL_CAP"];
const CONSERVATIVE_BUCKETS: readonly MfCategory[] = ["BALANCED_ADVANTAGE"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface MonthlyPicks {
  equity: FundAnalytics | null; // #1 Equity Wealth Pick: Flexi Cap, Nifty 50, Mid Cap or Small Cap
  conservative: FundAnalytics | null; // #1 Conservative / Lumpsum Parking Pick: Balanced Advantage
}

const bucketOf = (code: number): MfCategory | undefined => MF_WATCHLIST.find((w) => w.code === code)?.category;

// Direct-Growth, at least three years of NAVs, and a score. No 1-year figure enters the ranking: it is a point-to-point
// winner, so it rewards luck over the last twelve months.
function eligible(f: FundAnalytics): boolean {
  return classifyPlan(f.schemeName) === "DIRECT" && optionOf(f.schemeName) === "GROWTH" && f.historyYears >= 3 && f.consistencyScore !== null && f.cagr3y !== null;
}

// Ranking, best first: Consistency Score, then 3-year rolling windows that beat the category median, then Sortino (downside
// protection), then the 5-year rolling median, then the smaller maximum drawdown.
const desc = (x: number | null | undefined) => x ?? -Infinity;
export function selectMonthlyTopMutualFund(funds: readonly FundAnalytics[]): MonthlyPicks {
  const pool = funds.filter(eligible);
  const top = (buckets: readonly MfCategory[]) => {
    const inBucket = pool.filter((f) => {
      const b = bucketOf(f.schemeCode);
      return b !== undefined && buckets.includes(b);
    });
    inBucket.sort(
      (a, b) =>
        b.consistencyScore! - a.consistencyScore! ||
        desc(b.categoryBeat?.threeYear) - desc(a.categoryBeat?.threeYear) ||
        desc(b.sortino) - desc(a.sortino) ||
        desc(b.rolling5y?.median) - desc(a.rolling5y?.median) ||
        Math.abs(a.maxDrawdown ?? 1) - Math.abs(b.maxDrawdown ?? 1),
    );
    return inBucket[0] ?? null;
  };
  return { equity: top(EQUITY_BUCKETS), conservative: top(CONSERVATIVE_BUCKETS) };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pctOf = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const inr = (v: number) => `₹${Math.round(v).toLocaleString("en-IN")}`;

export function monthLabel(ymd: string): string {
  return `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
}

// One pick's block: name, score, NAV, returns, gross growth on 3 years, reasons, and when to use it.
function pickBlock(pick: FundAnalytics, peers: readonly FundAnalytics[], heading: string, note: string): string[] {
  const category = (pick.category ?? "Category not listed").replace(/^(Equity|Hybrid|Other) Scheme - /, "");
  const g3 = pick.gross.find((g) => g.years === 3);
  const lump = g3?.lumpsum ? inr(g3.lumpsum.value) : "n/a";
  const sip = g3?.sip ? `${inr(g3.sip.value)} (Invested ${inr(g3.sip.invested)})` : "n/a";
  return [
    `<b>${esc(heading)}</b>`,
    `<i>${esc(note)}</i>`,
    `<b>Fund:</b> ${esc(pick.schemeName)} (Direct · Growth)`,
    `<b>Category:</b> ${esc(category)} | <b>Score:</b> ${pick.consistencyScore}/100`,
    `<b>Latest NAV:</b> ₹${pick.latestNav?.toFixed(4) ?? "n/a"} (${pick.latestNavDate ?? "n/a"})`,
    `<b>Returns &amp; Gross Growth:</b>`,
    `• 1Y: ${pctOf(pick.cagr1y)} | 3Y CAGR: ${pctOf(pick.cagr3y)} | 5Y CAGR: ${pctOf(pick.cagr5y)}`,
    `• Sortino (3Y): ${pick.sortino === null ? "n/a" : pick.sortino.toFixed(2)} | 3Y rolling beats category in: ${pctOf(pick.categoryBeat?.threeYear ?? null)}`,
    `• ₹1,00,000 One-Time (3Y Gross): ${lump}`,
    `• ₹10,000/mo SIP (3Y Gross): ${sip}`,
    `<b>Why It Is Better:</b>`,
    ...explainFund(pick, peers).map((r, i) => `${i + 1}. ${esc(r)}`),
  ];
}

// The Telegram text for both picks. A missing pick says so rather than disappearing.
export function formatMonthlyPicks(picks: MonthlyPicks, peers: readonly FundAnalytics[], label: string, cutoff?: NavCutoff): string {
  const lines = [`🏆 <b>Monthly Top Mutual Fund Picks (${label})</b>`, ...(cutoff ? [`<i>${esc(describeCutoff(cutoff))}</i>`] : []), ``];
  lines.push(
    ...(picks.equity
      ? pickBlock(picks.equity, peers, "1. Equity Wealth Pick", WHY_EQUITY_PICK)
      : ["<b>1. Equity Wealth Pick</b>", "No equity fund qualifies this month."]),
  );
  lines.push(``);
  lines.push(
    ...(picks.conservative
      ? pickBlock(picks.conservative, peers, "2. Conservative / Lumpsum Parking Pick", WHY_CONSERVATIVE_PICK)
      : ["<b>2. Conservative / Lumpsum Parking Pick</b>", "No Balanced Advantage fund qualifies this month."]),
  );
  return lines.join("\n");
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

// Sends the month's picks once, in the first week of the IST month, inside the window. A failed send is retried on the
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
  const picks = selectMonthlyTopMutualFund(funds);
  if (!picks.equity && !picks.conservative) return { sent: false, reason: "NO_ELIGIBLE_FUND", key };

  const res = await deps.send(formatMonthlyPicks(picks, funds, monthLabel(ymd), navCutoffStatus(now)));
  if (!res.success) return { sent: false, reason: `SEND_FAILED: ${res.error ?? "unknown"}`, key };
  sentMonths.add(key);
  void persistMonthKey(key, now, io).catch(() => false);
  return { sent: true, reason: "PICKS_SENT", key };
}
