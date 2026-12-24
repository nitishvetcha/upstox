// The one short-lived server-side cache for Upstox data (quotes, chains, candles, futures, news).
// Kept on globalThis: Next can load modules once per route bundle, and every route must share one cache.
// Bounded: expired entries are pruned, and the least recently used entries are evicted above MAX_ENTRIES.
type Entry = { expires: number; value: Promise<unknown>; pinned: boolean };
const g = globalThis as typeof globalThis & { __upstoxCache?: Map<string, Entry> };
const cache = (g.__upstoxCache ??= new Map<string, Entry>());

// Insertion order of a Map is the recency order here: a hit moves its entry to the end.
// Must hold one full stock scan (about 200 daily-candle keys): below that, every scan evicts and re-downloads its own history.
export const MAX_ENTRIES = 400;

export function clearUpstoxCache() {
  cache.clear();
}

export function upstoxCacheSize() {
  return cache.size;
}

function enforceBounds(now: number) {
  for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key);
  // Pinned entries are exempt from LRU eviction (expiry above still removes them). Only a few are ever pinned.
  for (const [key, entry] of cache) {
    if (cache.size <= MAX_ENTRIES) break;
    if (!entry.pinned) cache.delete(key);
  }
}

// pinned: keep this entry through LRU eviction until it expires, so a burst of other keys cannot push out a
// lookup that the rest of the boot depends on (for example the day's option contracts).
export function cached<T>(key: string, ttl: number, load: () => Promise<T>, options: { pinned?: boolean } = {}): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) {
    cache.delete(key);
    cache.set(key, hit); // refresh recency
    return hit.value as Promise<T>;
  }
  if (hit) cache.delete(key);
  const value = load(); // the promise is cached, so concurrent callers share one request
  cache.set(key, { expires: now + ttl, value, pinned: options.pinned === true });
  value.catch(() => cache.get(key)?.value === value && cache.delete(key)); // never cache failures
  enforceBounds(now);
  return value;
}
