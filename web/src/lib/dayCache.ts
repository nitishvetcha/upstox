// A small in-memory cache whose entries expire when the IST day changes. Bounded: it clears when it reaches `max` keys.
export function createDayCache<T>(max = 300) {
  const entries = new Map<string, { day: string; value: T }>();
  return {
    get(key: string, day: string): T | null {
      const hit = entries.get(key);
      return hit && hit.day === day ? hit.value : null;
    },
    set(key: string, day: string, value: T): void {
      if (!entries.has(key) && entries.size >= max) entries.clear();
      entries.set(key, { day, value });
    },
    size(): number {
      return entries.size;
    },
  };
}
