import { istToday } from "../time.ts";

// Single source for active index option lot sizes (2026). Every live fallback reads this table; nothing else hardcodes an index lot.
// Historical lot schedules for research live in research/indexCalendars.ts and are not used for live sizing.
export const INDEX_LOT_SIZES: Readonly<Record<string, number>> = {
  NIFTY: 65,
  BANKNIFTY: 30,
  FINNIFTY: 60,
  MIDCPNIFTY: 120,
  SENSEX: 20,
  BANKEX: 30,
};

// Dated revisions announced for a later day. Applied when `now` is on or after the day (IST).
const REVISIONS: ReadonlyArray<{ key: string; fromDay: string; lot: number }> = [{ key: "SENSEX", fromDay: "2027-01-01", lot: 25 }];

const KEYS_LONGEST_FIRST = Object.keys(INDEX_LOT_SIZES).sort((a, b) => b.length - a.length);

// The index named in free text ("BANK NIFTY", "NIFTY 50", "NIFTY MIDCAP SELECT"). Null when none matches.
// Longest key first, so BANKNIFTY is never read as NIFTY.
export function indexLotSizeFromName(name: string, now: Date = new Date()): number | null {
  const upper = name.toUpperCase().replace(/\s+/g, "");
  const key = upper.includes("MIDCAP") ? "MIDCPNIFTY" : KEYS_LONGEST_FIRST.find((k) => upper.includes(k));
  if (!key) return null;
  const today = istToday(now);
  const revision = REVISIONS.find((r) => r.key === key && today >= r.fromDay);
  return revision ? revision.lot : INDEX_LOT_SIZES[key];
}

// The provider's lot wins whenever it is positive. Only an omitted or invalid provider lot falls back to the table.
// Null when neither is known: the caller must fail closed (no BUY, no sizing), never guess.
export function resolveIndexLot(providerLot: number | null | undefined, underlying: string, now: Date = new Date()): number | null {
  if (typeof providerLot === "number" && Number.isFinite(providerLot) && providerLot > 0) return providerLot;
  return indexLotSizeFromName(underlying, now);
}
