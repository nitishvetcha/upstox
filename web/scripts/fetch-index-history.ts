// Downloads NIFTY 50 and BANKNIFTY 1-minute intraday history from Upstox into .data/history (git-ignored), in monthly chunks.
// Read-only market data. Usage:
//   MARKET_DATA_PROVIDER=upstox UPSTOX_COLLECTION_ENABLED=true node --experimental-strip-types scripts/fetch-index-history.ts
// Optional: FETCH_FROM=2022-01-01 FETCH_TO=2026-12-08 (IST dates, inclusive).
// Stops on the first non-success response (no retry). Chunks already on disk are skipped, so a re-run only fetches the gaps.
import fs from "node:fs";
import path from "node:path";
import { assertCollectionAuthorized } from "./lib/collectionGuard.mjs";
assertCollectionAuthorized("fetch-index-history.ts", "upstox");
import { UPSTOX_API_BASE } from "../src/lib/services/upstoxEndpoints.ts";

const HISTORY_DIR = path.join(process.cwd(), ".data", "history");
const INDICES = [
  { id: "NIFTY", key: "NSE_INDEX|Nifty 50", file: "NSE_INDEX_Nifty_50" },
  { id: "BANKNIFTY", key: "NSE_INDEX|Nifty Bank", file: "NSE_INDEX_Nifty_Bank" },
];
const FROM = process.env.FETCH_FROM ?? "2022-01-01";
const TO = process.env.FETCH_TO ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const CHUNK_DAYS = 28; // Upstox 1-minute requests are capped by range; a 28-day window stays inside the cap.

type Candle = { timestamp: string; open: number; high: number; low: number; close: number; volume: number | null };

// Token: the login token in .data/upstox-token.json when it is still valid; otherwise the configured Analytics Token
// (UPSTOX_ANALYTICS_TOKEN, from the environment or .env.local). The value is never printed.
function configuredAnalyticsToken(): string | null {
  if (process.env.UPSTOX_ANALYTICS_TOKEN) return process.env.UPSTOX_ANALYTICS_TOKEN;
  const envFile = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envFile)) return null;
  const line = fs.readFileSync(envFile, "utf8").split("\n").find((l) => l.startsWith("UPSTOX_ANALYTICS_TOKEN="));
  return line ? line.slice("UPSTOX_ANALYTICS_TOKEN=".length).trim().replace(/^["']|["']$/g, "") || null : null;
}

const tokenFile = path.join(process.cwd(), ".data", "upstox-token.json");
const stored = fs.existsSync(tokenFile)
  ? (JSON.parse(fs.readFileSync(tokenFile, "utf8")) as { accessToken?: string; expiresAt?: string; invalidatedAt?: string | null })
  : {};
const loginValid = Boolean(stored.accessToken && !stored.invalidatedAt && stored.expiresAt && Date.parse(stored.expiresAt) > Date.now());
const analytics = loginValid ? null : configuredAnalyticsToken();
const token = loginValid ? stored.accessToken! : analytics;
if (!token) {
  console.error("STOP: no valid Upstox token: the login token is expired and no UPSTOX_ANALYTICS_TOKEN is configured. No request made.");
  process.exit(1);
}
console.log(`[TOKEN] using ${loginValid ? "login token" : "Analytics Token (configured)"}; value not logged`);

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// Upstox v3 path: /v3/historical-candle/{key}/minutes/1/{to}/{from}
async function fetchChunk(key: string, from: string, to: string): Promise<Candle[]> {
  const url = `${UPSTOX_API_BASE}/v3/historical-candle/${encodeURIComponent(key)}/minutes/1/${to}/${from}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { candles?: unknown[][] }; errors?: { errorCode?: string }[] } | null;
  if (!res.ok || body?.status !== "success") {
    const code = body?.errors?.[0]?.errorCode ?? `HTTP_${res.status}`;
    throw new Error(`${key} ${from}..${to} returned ${code}; stopping, no retry`);
  }
  return (body.data?.candles ?? []).map((r) => ({
    timestamp: String(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
    volume: typeof r[5] === "number" ? r[5] : null,
  }));
}

async function main() {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  for (const idx of INDICES) {
    let total = 0;
    let first: string | null = null;
    let last: string | null = null;
    for (let from = FROM; from <= TO; from = addDays(from, CHUNK_DAYS)) {
      const to = addDays(from, CHUNK_DAYS - 1) < TO ? addDays(from, CHUNK_DAYS - 1) : TO;
      const out = path.join(HISTORY_DIR, `${idx.file}_1m_${from}_${to}.json`);
      if (fs.existsSync(out)) {
        const rows = JSON.parse(fs.readFileSync(out, "utf8")) as Candle[];
        console.log(`${idx.id} ${from}..${to}: already on disk, ${rows.length} bars`);
        total += rows.length;
        for (const r of rows) {
          if (first === null || r.timestamp < first) first = r.timestamp;
          if (last === null || r.timestamp > last) last = r.timestamp;
        }
        continue;
      }
      const rows = await fetchChunk(idx.key, from, to);
      fs.writeFileSync(out, JSON.stringify(rows));
      console.log(`${idx.id} ${from}..${to}: ${rows.length} bars`);
      total += rows.length;
      for (const r of rows) {
        if (first === null || r.timestamp < first) first = r.timestamp;
        if (last === null || r.timestamp > last) last = r.timestamp;
      }
    }
    console.log(`${idx.id} 1m total: ${total} bars, first ${first ?? "n/a"}, last ${last ?? "n/a"}`);
  }
}

main().catch((err) => {
  console.error(`STOP: ${(err as Error).message}`);
  process.exit(1);
});
