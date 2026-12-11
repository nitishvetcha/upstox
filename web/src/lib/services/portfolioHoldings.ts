// Stock holdings for My Portfolio Health. Read-only: one GET to Upstox (SAFETY-03 read-only allow-list), or a local CSV.
// Fails closed: a malformed row rejects the whole CSV, and a failed Upstox call falls back to the CSV or reports unavailable.
import * as fs from "node:fs";
import * as path from "node:path";
import { get } from "./upstoxMarket.ts";

export interface HeldStock {
  symbol: string;
  quantity: number;
  avgPrice: number | null;
}

export type HoldingsSource = "UPSTOX" | "CSV" | "UNAVAILABLE";
export const LONG_TERM_HOLDINGS_ENDPOINT = "/v2/portfolio/long-term-holdings";
export const HOLDINGS_CSV_DEFAULT = process.env.STOCK_HOLDINGS_CSV ?? path.join(process.cwd(), ".data", "stock-holdings.csv");
const SYMBOL = /^[A-Z0-9&-]{1,20}$/;

// Upstox returns an array of holdings; a row without a symbol or a positive quantity is skipped, never guessed.
export function parseUpstoxHoldings(body: unknown): HeldStock[] | null {
  if (!Array.isArray(body)) return null;
  const out: HeldStock[] = [];
  for (const row of body) {
    const r = (row ?? {}) as Record<string, unknown>;
    const symbol = typeof r.trading_symbol === "string" ? r.trading_symbol.trim().toUpperCase() : null;
    const quantity = typeof r.quantity === "number" ? r.quantity : null;
    if (!symbol || !SYMBOL.test(symbol) || quantity === null || !(quantity > 0)) continue;
    const avg = typeof r.average_price === "number" && Number.isFinite(r.average_price) && r.average_price > 0 ? r.average_price : null;
    out.push({ symbol, quantity, avgPrice: avg });
  }
  return out;
}

// CSV with the header symbol,quantity,avg_price (avg_price may be blank). Any bad row rejects the file.
export function parseHoldingsCsv(text: string): HeldStock[] | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length < 2 || lines[0].toLowerCase() !== "symbol,quantity,avg_price") return null;
  const out: HeldStock[] = [];
  for (const line of lines.slice(1)) {
    const [sym, qty, avg, ...extra] = line.split(",").map((c) => c.trim());
    const symbol = (sym ?? "").toUpperCase();
    const quantity = Number(qty);
    const avgPrice = avg === undefined || avg === "" ? null : Number(avg);
    if (extra.length || !SYMBOL.test(symbol) || !Number.isFinite(quantity) || quantity <= 0) return null;
    if (avgPrice !== null && (!Number.isFinite(avgPrice) || avgPrice <= 0)) return null;
    out.push({ symbol, quantity, avgPrice });
  }
  return out;
}

export function readHoldingsCsv(file: string = HOLDINGS_CSV_DEFAULT): HeldStock[] | null {
  try {
    return parseHoldingsCsv(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export interface HoldingsLoad {
  source: HoldingsSource;
  holdings: HeldStock[];
  error: string | null;
}

// Upstox first when a token exists and the provider is live; the CSV when Upstox is unavailable; else unavailable.
export async function loadStockHoldings(token: string | null, csvFile: string = HOLDINGS_CSV_DEFAULT): Promise<HoldingsLoad> {
  if (token) {
    try {
      const rows = parseUpstoxHoldings(await get(token, LONG_TERM_HOLDINGS_ENDPOINT, {}, { index: "portfolio" }));
      if (rows) return { source: "UPSTOX", holdings: rows, error: null };
    } catch (err) {
      const fallback = readHoldingsCsv(csvFile);
      if (fallback) return { source: "CSV", holdings: fallback, error: `Upstox holdings unavailable: ${err instanceof Error ? err.message : String(err)}` };
      return { source: "UNAVAILABLE", holdings: [], error: `Upstox holdings unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const csv = readHoldingsCsv(csvFile);
  if (csv) return { source: "CSV", holdings: csv, error: null };
  return { source: "UNAVAILABLE", holdings: [], error: token ? "Upstox returned no holdings and no CSV is present" : "No Upstox connection and no holdings CSV" };
}
