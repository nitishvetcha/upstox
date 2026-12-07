// Client for the public mutual fund API (api.mfapi.in). Results live only in memory, with their own bounded cache,
// so NAV history cannot push Upstox entries out of the shared cache. Nothing here writes to the database.
import { parseNavRows, type NavPoint, type RawNavRow } from "./nav.ts";
import type { SchemeMeta } from "./analytics.ts";

const BASE = "https://api.mfapi.in/mf";
export const SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
export const NAV_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_CACHE_ENTRIES = 50;
const TIMEOUT_MS = 8_000;

export class MfInputError extends Error {}

export interface SearchHit {
  schemeCode: number;
  schemeName: string;
}

export interface SchemeHistory {
  meta: SchemeMeta;
  series: NavPoint[];
}

export type Fetcher = (url: string) => Promise<unknown>;

type Entry = { expires: number; value: Promise<unknown> };

// One map per server process: every route bundle shares it through globalThis, as the Upstox cache does.
const g = globalThis as typeof globalThis & { __mfCache?: Map<string, Entry> };
export const sharedMfCache = (): Map<string, Entry> => (g.__mfCache ??= new Map<string, Entry>());

export const defaultFetcher: Fetcher = async (url) => {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`mutual fund data unavailable (${res.status})`);
  return res.json();
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseSearch(body: unknown): SearchHit[] {
  if (!Array.isArray(body)) throw new Error("unexpected search response");
  const hits: SearchHit[] = [];
  for (const row of body) {
    if (isRecord(row) && typeof row.schemeCode === "number" && typeof row.schemeName === "string") {
      hits.push({ schemeCode: row.schemeCode, schemeName: row.schemeName });
    }
  }
  return hits;
}

export function parseHistory(body: unknown, code: number): SchemeHistory {
  if (!isRecord(body) || !isRecord(body.meta) || !Array.isArray(body.data)) throw new Error("unexpected NAV response");
  const m = body.meta;
  const meta: SchemeMeta = {
    scheme_code: code,
    scheme_name: typeof m.scheme_name === "string" ? m.scheme_name : `Scheme ${code}`,
    scheme_category: typeof m.scheme_category === "string" ? m.scheme_category : null,
  };
  return { meta, series: parseNavRows(body.data as RawNavRow[]) };
}

export function normaliseQuery(q: string): string {
  const term = q.trim().replace(/\s+/g, " ");
  if (term.length < 3 || term.length > 80) throw new MfInputError("search needs 3 to 80 characters");
  return term;
}

export function checkCode(code: number): number {
  if (!Number.isInteger(code) || code < 1 || code > 9_999_999) throw new MfInputError("scheme code must be a whole number");
  return code;
}

export function createMfClient(
  deps: { fetch: Fetcher; now: () => number },
  cache: Map<string, Entry> = sharedMfCache(),
) {
  // Concurrent callers share one request; a failed request is dropped from the cache at once.
  const load = <T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> => {
    const now = deps.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) {
      cache.delete(key);
      cache.set(key, hit);
      return hit.value as Promise<T>;
    }
    if (hit) cache.delete(key);
    const value = fn();
    cache.set(key, { expires: now + ttl, value });
    value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key);
    });
    for (const [k, e] of cache) if (e.expires <= now) cache.delete(k);
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
    return value;
  };

  return {
    search(q: string): Promise<SearchHit[]> {
      const term = normaliseQuery(q);
      return load(`search:${term.toLowerCase()}`, SEARCH_TTL_MS, async () =>
        parseSearch(await deps.fetch(`${BASE}/search?q=${encodeURIComponent(term)}`)));
    },
    history(code: number): Promise<SchemeHistory> {
      const safe = checkCode(code);
      return load(`nav:${safe}`, NAV_TTL_MS, async () => parseHistory(await deps.fetch(`${BASE}/${safe}`), safe));
    },
  };
}

export const mfClient = createMfClient({ fetch: defaultFetcher, now: () => Date.now() });
