// Downloads daily India VIX (NSE_INDEX|India VIX) from the Upstox historical API into .data/history-vix/ (git-ignored).
// Read-only market data. Only the in-sample window 2022-01-01..2024-12-31 is fetched by default. Usage (from web/):
//   MARKET_DATA_PROVIDER=upstox UPSTOX_COLLECTION_ENABLED=true node --experimental-strip-types scripts/fetch-india-vix.ts
// Optional: FETCH_FROM=YYYY-MM-DD FETCH_TO=YYYY-MM-DD (IST dates, inclusive). Stops on the first non-success response; no retry.
import fs from "node:fs";
import path from "node:path";
import { assertCollectionAuthorized } from "./lib/collectionGuard.mjs";
assertCollectionAuthorized("fetch-india-vix.ts", "upstox");
import { UPSTOX_API_BASE } from "../src/lib/services/upstoxEndpoints.ts";

const OUT_DIR = path.join(process.cwd(), ".data", "history-vix");
const KEY = "NSE_INDEX|India VIX";
const FROM = process.env.FETCH_FROM ?? "2022-01-01";
const TO = process.env.FETCH_TO ?? "2024-12-31";
const CHUNK_DAYS = 300; // daily candles are not capped as tightly as minutes; 300 days per request

type Day = { date: string; open: number; high: number; low: number; close: number };

// The Analytics Token from .env.local (the same source fetch-index-history.ts uses). Its value is never printed.
function analyticsToken(): string | null {
  if (process.env.UPSTOX_ANALYTICS_TOKEN) return process.env.UPSTOX_ANALYTICS_TOKEN;
  const envFile = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envFile)) return null;
  const line = fs.readFileSync(envFile, "utf8").split("\n").find((l) => l.startsWith("UPSTOX_ANALYTICS_TOKEN="));
  return line ? line.slice("UPSTOX_ANALYTICS_TOKEN=".length).trim().replace(/^["']|["']$/g, "") || null : null;
}

const token = analyticsToken();
if (!token) {
  console.error("STOP: UPSTOX_ANALYTICS_TOKEN is not set in the environment or .env.local. No request made.");
  process.exit(1);
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// Upstox v3 daily path: /v3/historical-candle/{key}/days/1/{to}/{from}
async function fetchChunk(from: string, to: string): Promise<Day[]> {
  const url = `${UPSTOX_API_BASE}/v3/historical-candle/${encodeURIComponent(KEY)}/days/1/${to}/${from}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { candles?: unknown[][] }; errors?: { errorCode?: string }[] } | null;
  if (!res.ok || body?.status !== "success") {
    const code = body?.errors?.[0]?.errorCode ?? `HTTP_${res.status}`;
    throw new Error(`${KEY} ${from}..${to} returned ${code}; stopping, no retry`);
  }
  return (body.data?.candles ?? []).map((r) => ({
    date: String(r[0]).slice(0, 10), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
  }));
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const byDate = new Map<string, Day>();
  for (let from = FROM; from <= TO; from = addDays(from, CHUNK_DAYS)) {
    const to = addDays(from, CHUNK_DAYS - 1) < TO ? addDays(from, CHUNK_DAYS - 1) : TO;
    for (const d of await fetchChunk(from, to)) byDate.set(d.date, d);
    console.log(`${from}..${to}: ${byDate.size} days so far`);
  }
  const rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const out = path.join(OUT_DIR, `NSE_INDEX_India_VIX_1d_${FROM}_${TO}.json`);
  fs.writeFileSync(out, JSON.stringify(rows));
  console.log(`wrote ${out}: ${rows.length} daily closes`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
