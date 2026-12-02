// Upstox company fundamentals (v2 /fundamentals/{isin}/...), fetched on demand and cached per ISIN.
// Never called from the 60-second background loop. Each endpoint is independent: one failing returns partial data.
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";

export const FUNDAMENTALS_TTL_MS = 24 * 60 * 60 * 1000;
export const PARTIAL_TTL_MS = 60 * 60 * 1000; // a partial result is retried after an hour, not a day

export interface Hist { period: string; value: number; change: number | null }
export interface KeyRatio { company: number | null; sector: number | null }
export interface CorporateAction { name: string; expiryDate: string; amount: number | null; ratio: string | null }

export interface FundamentalsBundle {
  isin: string;
  fetchedAt: string;
  keyRatios: Record<string, KeyRatio> | null;          // keyed by "P/E", "P/B", "ROE", "ROCE", "EV/EBITDA", "ROA"
  revenue: Hist[] | null;                              // yearly, newest first
  netProfit: Hist[] | null;
  liabilityToAsset: { period: string; ratio: number }[] | null; // newest first
  operatingCashFlow: Hist[] | null;
  holdings: Record<string, { period: string; value: number }[]> | null; // category -> newest first
  corporateActions: CorporateAction[] | null;
  errors: string[];                                    // endpoints that failed
}

// ── Pure parsers (tolerant: malformed input yields null, never throws) ──────────

// "20.15" -> 20.15, "4.39%" -> 4.39, "1,234" -> 1234. Non-numeric -> null.
export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const n = Number(v.replace(/[%,\s]/g, ""));
  return v.trim() !== "" && Number.isFinite(n) ? n : null;
}

const dataArray = (body: unknown): unknown[] | null => {
  const d = (body as { data?: unknown } | null)?.data;
  return Array.isArray(d) ? d : null;
};

export function parseKeyRatios(body: unknown): Record<string, KeyRatio> | null {
  const rows = dataArray(body);
  if (!rows) return null;
  const out: Record<string, KeyRatio> = {};
  for (const r of rows as { name?: unknown; company_value?: unknown; sector_value?: unknown }[]) {
    if (typeof r?.name !== "string") continue;
    out[r.name] = { company: num(r.company_value), sector: num(r.sector_value) };
  }
  return Object.keys(out).length ? out : null;
}

const historyOf = (x: unknown): Hist[] =>
  (Array.isArray(x) ? x : [])
    .map((h: { period?: unknown; value?: unknown; change?: unknown }) => ({
      period: typeof h?.period === "string" ? h.period : "",
      value: num(h?.value) ?? NaN,
      change: num(h?.change),
    }))
    .filter((h) => Number.isFinite(h.value) && h.period !== "");

// Income statement: category "revenue" and "net_profit", values in crore, newest first as served.
export function parseIncome(body: unknown): { revenue: Hist[] | null; netProfit: Hist[] | null } | null {
  const d = (body as { data?: { income_statement?: unknown } } | null)?.data;
  const rows = Array.isArray(d?.income_statement) ? (d!.income_statement as { category?: unknown; history?: unknown }[]) : null;
  if (!rows) return null;
  const find = (cat: string) => {
    const h = historyOf(rows.find((r) => r?.category === cat)?.history);
    return h.length ? h : null;
  };
  return { revenue: find("revenue"), netProfit: find("net_profit") };
}

export function parseBalance(body: unknown): { period: string; ratio: number }[] | null {
  const d = (body as { data?: { history?: unknown } } | null)?.data;
  if (!Array.isArray(d?.history)) return null;
  const out = (d!.history as { period?: unknown; total_asset?: unknown; total_liability?: unknown }[])
    .map((h) => ({ period: String(h?.period ?? ""), a: num(h?.total_asset), l: num(h?.total_liability) }))
    .filter((h) => h.period && h.a && h.a > 0 && h.l !== null)
    .map((h) => ({ period: h.period, ratio: Math.round(((h.l as number) / h.a!) * 10_000) / 10_000 }));
  return out.length ? out : null;
}

export function parseCashFlow(body: unknown): Hist[] | null {
  const d = (body as { data?: { cash_flow?: unknown } } | null)?.data;
  const rows = Array.isArray(d?.cash_flow) ? (d!.cash_flow as { category?: unknown; history?: unknown }[]) : null;
  if (!rows) return null;
  const h = historyOf(rows.find((r) => r?.category === "operating")?.history);
  return h.length ? h : null;
}

export function parseHoldings(body: unknown): Record<string, { period: string; value: number }[]> | null {
  const rows = dataArray(body) as { category?: unknown; history?: unknown }[] | null;
  if (!rows) return null;
  const out: Record<string, { period: string; value: number }[]> = {};
  for (const r of rows) {
    if (typeof r?.category !== "string") continue;
    const h = historyOf(r.history).map(({ period, value }) => ({ period, value }));
    if (h.length) out[r.category] = h;
  }
  return Object.keys(out).length ? out : null;
}

export function parseActions(body: unknown): CorporateAction[] | null {
  const rows = dataArray(body) as { name?: unknown; expiry_date?: unknown; amount?: unknown; ratio?: unknown }[] | null;
  if (!rows) return null;
  return rows
    .filter((r) => typeof r?.name === "string")
    .map((r) => ({
      name: String(r.name),
      expiryDate: typeof r.expiry_date === "string" ? r.expiry_date : "",
      amount: num(r.amount),
      ratio: typeof r.ratio === "string" ? r.ratio : null,
    }));
}

// ── Fetch + cache ─────────────────────────────────────────────────────────────

export type FetchFn = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; cache: RequestCache }) => Promise<Response>;

async function getJson(url: string, path: string, token: string, fetchFn: FetchFn): Promise<unknown> {
  assertUpstoxNetworkAllowed(path);
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return res.json();
}

export async function fetchFundamentals(isin: string, token: string, fetchFn: FetchFn = fetch as FetchFn, now = new Date()): Promise<FundamentalsBundle> {
  const base = `/v2/fundamentals/${encodeURIComponent(isin)}`;
  const url = (p: string, q = "") => `${UPSTOX_API_BASE}${base}${p}${q}`;
  const errors: string[] = [];
  const attempt = async <T>(label: string, p: string, parse: (b: unknown) => T | null): Promise<T | null> => {
    try {
      const v = parse(await getJson(url(p), `${base}${p}`, token, fetchFn));
      if (v === null) errors.push(`${label}: unexpected response`);
      return v;
    } catch (e) {
      errors.push(`${label}: ${(e as Error).message}`);
      return null;
    }
  };
  const [keyRatios, income, balance, cashFlow, holdings, actions] = await Promise.all([
    attempt("key-ratios", "/key-ratios", parseKeyRatios),
    attempt("income-statement", "/income-statement", parseIncome),
    attempt("balance-sheet", "/balance-sheet", parseBalance),
    attempt("cash-flow", "/cash-flow", parseCashFlow),
    attempt("share-holdings", "/share-holdings", parseHoldings),
    attempt("corporate-actions", "/corporate-actions", parseActions),
  ]);
  return {
    isin,
    fetchedAt: now.toISOString(),
    keyRatios,
    revenue: income?.revenue ?? null,
    netProfit: income?.netProfit ?? null,
    liabilityToAsset: balance,
    operatingCashFlow: cashFlow,
    holdings,
    corporateActions: actions,
    errors,
  };
}

const cache = new Map<string, { expiresAt: number; bundle: FundamentalsBundle }>();

// Cached per ISIN: 24 hours when complete, 1 hour when any endpoint failed.
export async function getFundamentals(isin: string, token: string, fetchFn: FetchFn = fetch as FetchFn, now = new Date()): Promise<FundamentalsBundle> {
  const hit = cache.get(isin);
  if (hit && hit.expiresAt > now.getTime()) return hit.bundle;
  const bundle = await fetchFundamentals(isin, token, fetchFn, now);
  cache.set(isin, { expiresAt: now.getTime() + (bundle.errors.length ? PARTIAL_TTL_MS : FUNDAMENTALS_TTL_MS), bundle });
  return bundle;
}

export function clearFundamentalsCache(): void {
  cache.clear();
}
