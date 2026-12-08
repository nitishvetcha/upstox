// Query parsing for /api/intraday-chart and /api/daily-chart. Pure: no I/O, so the rules are unit-tested directly.
// A chart is for an index (by id), a stock (by NSE symbol), and optionally one option contract (by Upstox instrument key).
import { getUnderlyingInstrument, INSTRUMENTS } from "../services/instrumentRegistry.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../services/breadthConstituents.generated.ts";
import { LAB_STOCK_UNIVERSE } from "./stockUniverse.ts";

// Upstox instrument keys look like NSE_FO|12345. Anything else is refused before it reaches the upstream URL.
const OPTION_KEY = /^[A-Z_]+\|[A-Za-z0-9&_-]{1,40}$/;
// NSE symbols: letters, digits, '&' (M&M) and '-' (BAJAJ-AUTO).
const SYMBOL = /^[A-Z0-9&-]{1,20}$/;

export type ChartSubject =
  | { kind: "INDEX"; name: string; key: string | null }
  | { kind: "STOCK"; name: string; key: string | null };

export interface ChartQuery {
  subject: ChartSubject;
  minutes: 2 | 5;
  option: string | null;
}

export type ChartQueryResult = { ok: true; query: ChartQuery } | { ok: false; status: 400 | 404; error: string };

// NSE_EQ instrument key for a stock symbol: the lab universe first, then the liquid-constituent list. Null when unknown.
export function stockInstrumentKey(symbol: string): string | null {
  const s = symbol.trim().toUpperCase();
  const hit = LAB_STOCK_UNIVERSE.find((x) => x.symbol === s) ?? ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol.toUpperCase() === s);
  return hit?.instrumentKey ?? null;
}

// Registry id for an index id or symbol, case-insensitive. Null for anything else.
export function indexIdOf(v: string): string | null {
  const lower = v.trim().toLowerCase();
  const upper = v.trim().toUpperCase();
  return Object.values(INSTRUMENTS).find((i) => i.id === lower || i.symbol === upper)?.id ?? null;
}

export function parseChartQuery(sp: URLSearchParams): ChartQueryResult {
  const symbol = (sp.get("symbol") ?? "").trim().toUpperCase();
  const index = (sp.get("index") ?? "").trim();
  const minutesRaw = Number(sp.get("minutes") ?? "5");
  const option = sp.get("option");

  if (minutesRaw !== 2 && minutesRaw !== 5) return { ok: false, status: 400, error: "minutes must be 2 or 5" };
  if (option !== null && !OPTION_KEY.test(option)) return { ok: false, status: 400, error: "invalid option instrument key" };

  let subject: ChartSubject;
  if (symbol) {
    if (!SYMBOL.test(symbol)) return { ok: false, status: 400, error: "invalid symbol" };
    // An unknown stock is not an error for the caller: it simply has no instrument key, and the card keeps its stored bars.
    subject = { kind: "STOCK", name: symbol, key: stockInstrumentKey(symbol) };
  } else if (index) {
    // Accepts the registry id ("banknifty") or the symbol in any case ("BANKNIFTY"): lab cards send the symbol.
    const id = indexIdOf(index);
    if (!id) return { ok: false, status: 404, error: `Unknown index: ${index}` };
    subject = { kind: "INDEX", name: id, key: getUnderlyingInstrument(id)?.underlyingKey ?? null };
  } else {
    return { ok: false, status: 400, error: "symbol or index required" };
  }
  return { ok: true, query: { subject, minutes: minutesRaw, option } };
}
