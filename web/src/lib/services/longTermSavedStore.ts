// Saved long-term holdings, persisted in their own Supabase state (separate from the 15-day swing saved picks).
// Same guarantees as savedPicksPersistence.ts: hydrate before any read or write, refuse writes when the store cannot
// be read, union on write, and remove a holding only when the user deletes it (removedIds).
import { recalcLongTermReview } from "../levelRecalc.ts";
import { entryDateError, savedAtForEntryDate } from "../entryDate.ts";

export interface LongTermHolding {
  id: string;
  symbol: string;
  isin: string;
  savedAt: string;
  entryDate: string;          // YYYY-MM-DD buy date (may be backdated); savedAt is mid-morning IST on this day
  entryPrice: number;
  quantity: number;
  horizonCode: string;
  horizonLabel: string;
  verdict: string;
  score: number;
  buyZone: { low: number; high: number } | null;
  reviewLevel: number | null;
  reviewLevelBasis: string | null;
  reviewBufferFraction: number | null; // review distance below price, as a fraction, kept so an entry edit moves it
  reviewDate: string;
}

export interface HoldingsIo {
  enabled: () => boolean;
  load: () => Promise<unknown[] | null>; // null = store unavailable
  save: (holdings: LongTermHolding[]) => Promise<boolean>;
}

const isHolding = (x: unknown): x is LongTermHolding =>
  Boolean(x) && typeof x === "object" && typeof (x as LongTermHolding).id === "string" && typeof (x as LongTermHolding).symbol === "string";

export function mergeHoldings(local: LongTermHolding[], remote: unknown[], removedIds: string[] = []): LongTermHolding[] {
  const byId = new Map<string, LongTermHolding>();
  for (const h of remote) if (isHolding(h)) byId.set(h.id, h);
  for (const h of local) byId.set(h.id, h);
  return [...byId.values()].filter((h) => !removedIds.includes(h.id));
}

const state: { holdings: LongTermHolding[]; hydrated: boolean } = { holdings: [], hydrated: false };

export function resetLongTermSavedState(): void {
  state.holdings = [];
  state.hydrated = false;
}

// Once per process. A failed load leaves the store unhydrated: reads report unavailable and writes are refused.
export async function hydrateHoldings(io: HoldingsIo): Promise<boolean> {
  if (state.hydrated) return true;
  if (!io.enabled()) return false;
  const remote = await io.load();
  if (!remote) return false;
  state.holdings = mergeHoldings([], remote);
  state.hydrated = true;
  return true;
}

export async function listHoldings(io: HoldingsIo): Promise<{ available: boolean; holdings: LongTermHolding[] }> {
  const ok = await hydrateHoldings(io);
  return { available: ok, holdings: ok ? state.holdings : [] };
}

async function persist(io: HoldingsIo, next: LongTermHolding[], removedIds: string[] = []): Promise<LongTermHolding[] | null> {
  // Union with the stored copy first, so a stale in-memory list can never drop another holding.
  const remote = await io.load();
  if (!remote) return null;
  const merged = mergeHoldings(next, remote, removedIds);
  if (!(await io.save(merged))) return null;
  state.holdings = merged;
  return merged;
}

export interface NewHolding extends Omit<LongTermHolding, "id" | "savedAt" | "reviewLevel" | "reviewBufferFraction"> {
  reviewLevel: number | null;
  reviewBufferFraction: number | null;
}

export async function addHolding(io: HoldingsIo, input: NewHolding, now: Date): Promise<{ ok: true; holding: LongTermHolding } | { ok: false; error: string; detail?: string }> {
  if (!(await hydrateHoldings(io))) return { ok: false, error: "UNAVAILABLE" };
  const dateErr = entryDateError(input.entryDate, now);
  if (dateErr) return { ok: false, error: "INVALID_ENTRY_DATE", detail: dateErr };
  const holding: LongTermHolding = { ...input, id: `lt-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`, savedAt: savedAtForEntryDate(input.entryDate) };
  const stored = await persist(io, [...state.holdings, holding]);
  return stored ? { ok: true, holding } : { ok: false, error: "SAVE_FAILED" };
}

export interface HoldingPatch { entryPrice?: number; quantity?: number; reviewLevel?: number; entryDate?: string }

// Entry edits move the review floor with the saved buffer; an explicit reviewLevel overrides that.
export async function updateHolding(io: HoldingsIo, id: string, patch: HoldingPatch, now = new Date()): Promise<{ ok: true; holding: LongTermHolding } | { ok: false; error: string; detail?: string }> {
  if (!(await hydrateHoldings(io))) return { ok: false, error: "UNAVAILABLE" };
  const current = state.holdings.find((h) => h.id === id);
  if (!current) return { ok: false, error: "NOT_FOUND" };
  if (patch.entryDate !== undefined) {
    const dateErr = entryDateError(patch.entryDate, now);
    if (dateErr) return { ok: false, error: "INVALID_ENTRY_DATE", detail: dateErr };
  }
  const entryPrice = patch.entryPrice ?? current.entryPrice;
  const quantity = patch.quantity ?? current.quantity;
  let reviewLevel = current.reviewLevel;
  if (patch.reviewLevel !== undefined) reviewLevel = patch.reviewLevel;
  else if (patch.entryPrice !== undefined && current.reviewBufferFraction != null) reviewLevel = recalcLongTermReview(entryPrice, current.reviewBufferFraction);
  const entryDate = patch.entryDate ?? current.entryDate;
  const savedAt = patch.entryDate !== undefined ? savedAtForEntryDate(patch.entryDate) : current.savedAt;
  const updated: LongTermHolding = { ...current, entryPrice, quantity, reviewLevel, entryDate, savedAt };
  const stored = await persist(io, state.holdings.map((h) => (h.id === id ? updated : h)));
  return stored ? { ok: true, holding: updated } : { ok: false, error: "SAVE_FAILED" };
}

// Explicit delete only: the holding is removed from the stored copy too.
export async function removeHolding(io: HoldingsIo, id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await hydrateHoldings(io))) return { ok: false, error: "UNAVAILABLE" };
  if (!state.holdings.some((h) => h.id === id)) return { ok: false, error: "NOT_FOUND" };
  const stored = await persist(io, state.holdings.filter((h) => h.id !== id), [id]);
  return stored ? { ok: true } : { ok: false, error: "SAVE_FAILED" };
}
