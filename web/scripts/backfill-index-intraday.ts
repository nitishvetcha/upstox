// Downloads 1m and 5m intraday history for SENSEX, FINNIFTY and MIDCPNIFTY from Upstox into .data/history (git-ignored),
// in monthly-or-shorter chunks, using the same file names and bar schema as NIFTY and BANKNIFTY. Read-only market data.
// Usage:
//   MARKET_DATA_PROVIDER=upstox UPSTOX_COLLECTION_ENABLED=true node --experimental-strip-types scripts/backfill-index-intraday.ts
// Optional: FETCH_FROM=2022-01-01 FETCH_TO=2024-12-31 (IST dates, inclusive). FETCH_TO defaults to 2024-12-31 so the
// 2025–2026 OOS window is never downloaded by this script.
// Stops on the first non-success response (no retry). Chunks already on disk are skipped, so a re-run only fetches gaps.
// Volume: a non-positive index volume is stored as null (indices carry no traded volume).
import fs from "node:fs";
import path from "node:path";
import { assertCollectionAuthorized } from "./lib/collectionGuard.mjs";
assertCollectionAuthorized("backfill-index-intraday.ts", "upstox");
import { UPSTOX_API_BASE } from "../src/lib/services/upstoxEndpoints.ts";

const HISTORY_DIR = path.join(process.cwd(), ".data", "history");
export const INDEX_BACKFILL = [
  { id: "SENSEX", key: "BSE_INDEX|SENSEX", file: "BSE_INDEX_SENSEX" },
  { id: "FINNIFTY", key: "NSE_INDEX|Nifty Fin Service", file: "NSE_INDEX_Nifty_Fin_Service" },
  { id: "MIDCPNIFTY", key: "NSE_INDEX|NIFTY MID SELECT", file: "NSE_INDEX_NIFTY_MID_SELECT" },
] as const;
// BACKFILL_SET=sectors selects the NIFTY sector indices (1m only) that the equity lanes need beside NIFTY BANK.
export const SECTOR_BACKFILL = [
  { id: "NIFTY IT", key: "NSE_INDEX|Nifty IT", file: "NSE_INDEX_Nifty_IT" },
  { id: "NIFTY AUTO", key: "NSE_INDEX|Nifty Auto", file: "NSE_INDEX_Nifty_Auto" },
  { id: "NIFTY PHARMA", key: "NSE_INDEX|Nifty Pharma", file: "NSE_INDEX_Nifty_Pharma" },
  { id: "NIFTY METAL", key: "NSE_INDEX|Nifty Metal", file: "NSE_INDEX_Nifty_Metal" },
] as const;
const SECTORS = process.env.BACKFILL_SET === "sectors";
const INTERVALS: readonly (1 | 5)[] = SECTORS ? [1] : [1, 5];
const FROM = process.env.FETCH_FROM ?? "2022-01-01";
const TO = process.env.FETCH_TO ?? "2024-12-31";
const CHUNK_DAYS = 28; // keeps each request inside Upstox's intraday range cap
const PAUSE_MS = 250;

export type Candle = { timestamp: string; open: number; high: number; low: number; close: number; volume: number | null };

// Pure: one Upstox candle row ([ts, o, h, l, c, v, oi?]) to our bar schema. Exported for tests.
export function toBar(row: unknown[]): Candle {
  const v = typeof row[5] === "number" && Number.isFinite(row[5]) ? row[5] : null;
  return { timestamp: String(row[0]), open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]), volume: v !== null && v > 0 ? v : null };
}

// Token: the stored login token while valid, else the configured Analytics Token. The value is never printed.
function token(): string | null {
  const tokenFile = path.join(process.cwd(), ".data", "upstox-token.json");
  const stored = fs.existsSync(tokenFile)
    ? (JSON.parse(fs.readFileSync(tokenFile, "utf8")) as { accessToken?: string; expiresAt?: string; invalidatedAt?: string | null })
    : {};
  const loginValid = Boolean(stored.accessToken && !stored.invalidatedAt && stored.expiresAt && Date.parse(stored.expiresAt) > Date.now());
  if (loginValid) return stored.accessToken!;
  if (process.env.UPSTOX_ANALYTICS_TOKEN) return process.env.UPSTOX_ANALYTICS_TOKEN;
  const envFile = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envFile)) return null;
  const line = fs.readFileSync(envFile, "utf8").split("\n").find((l) => l.startsWith("UPSTOX_ANALYTICS_TOKEN="));
  return line ? line.slice("UPSTOX_ANALYTICS_TOKEN=".length).trim().replace(/^["']|["']$/g, "") || null : null;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchChunk(token: string, key: string, minutes: number, from: string, to: string): Promise<Candle[]> {
  const url = `${UPSTOX_API_BASE}/v3/historical-candle/${encodeURIComponent(key)}/minutes/${minutes}/${to}/${from}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { candles?: unknown[][] }; errors?: { errorCode?: string }[] } | null;
  if (!res.ok || body?.status !== "success") {
    const code = body?.errors?.[0]?.errorCode ?? `HTTP_${res.status}`;
    throw new Error(`${key} ${minutes}m ${from}..${to} returned ${code}; stopping, no retry`);
  }
  return (body.data?.candles ?? []).map(toBar);
}

async function main() {
  const tok = token();
  if (!tok) {
    console.error("STOP: no valid Upstox token and no UPSTOX_ANALYTICS_TOKEN configured. No request made.");
    process.exit(1);
  }
  console.log("[TOKEN] using a configured token; value not logged");
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const set: readonly { id: string; key: string; file: string }[] = SECTORS ? SECTOR_BACKFILL : INDEX_BACKFILL;
  for (const idx of set) {
    for (const interval of INTERVALS) {
      let total = 0;
      let first: string | null = null;
      let last: string | null = null;
      for (let from = FROM; from <= TO; from = addDays(from, CHUNK_DAYS)) {
        const to = addDays(from, CHUNK_DAYS - 1) < TO ? addDays(from, CHUNK_DAYS - 1) : TO;
        const out = path.join(HISTORY_DIR, `${idx.file}_${interval}m_${from}_${to}.json`);
        let rows: Candle[];
        if (fs.existsSync(out)) {
          rows = JSON.parse(fs.readFileSync(out, "utf8")) as Candle[];
          console.log(`${idx.id} ${interval}m ${from}..${to}: already on disk, ${rows.length} bars`);
        } else {
          rows = await fetchChunk(tok, idx.key, interval, from, to);
          fs.writeFileSync(out, JSON.stringify(rows));
          console.log(`${idx.id} ${interval}m ${from}..${to}: ${rows.length} bars`);
          await sleep(PAUSE_MS);
        }
        total += rows.length;
        for (const r of rows) {
          if (first === null || r.timestamp < first) first = r.timestamp;
          if (last === null || r.timestamp > last) last = r.timestamp;
        }
      }
      console.log(`${idx.id} ${interval}m total: ${total} bars, first ${first ?? "n/a"}, last ${last ?? "n/a"}`);
    }
  }
}

main().catch((err) => {
  console.error(`STOP: ${(err as Error).message}`);
  process.exit(1);
});
