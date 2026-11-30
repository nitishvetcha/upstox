// Saved picks: user-selected recommendations kept for review. Separate from the recommendation journal.
// A pick is NEVER a validated signal unless its validation status says so. Mock data cannot be saved as LIVE.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  istDay,
  isIntradayPick,
  isSessionCompleted,
  isOptionExpired,
  isPickCompleted,
} from "./savedPickFilter.ts";

export {
  istDay,
  isIntradayPick,
  isSessionCompleted,
  isOptionExpired,
  isPickCompleted,
};

export type PickSource = "MOCK" | "LIVE" | "RESEARCH";
export type ValidationStatus = "NOT_VALIDATED" | "RESEARCH_ONLY" | "VALIDATED";

export interface SavedPick {
  id: string;
  savedAt: string;            // ISO timestamp
  instrument: string;         // symbol or contract label
  instrumentType: "INDEX" | "STOCK" | "INDEX_OPTION" | "STOCK_OPTION" | "OTHER";
  direction: "LONG" | "SHORT";
  entry?: number | null;
  quantity?: number | null;
  stopLoss?: number | null;
  targets?: number[];
  source: PickSource;         // where the price data came from
  note?: string;
  validation: ValidationStatus;
}

export interface PickInput extends Omit<SavedPick, "id" | "savedAt" | "validation"> {
  validation?: ValidationStatus;
}

const SOURCES: PickSource[] = ["MOCK", "LIVE", "RESEARCH"];

// Display label for any pick. Unvalidated picks are always labelled NOT VALIDATED.
export function statusLabel(p: Pick<SavedPick, "validation" | "source">): string {
  if (p.source === "MOCK") return "MOCK DATA: NOT VALIDATED";
  if (p.validation === "VALIDATED") return "VALIDATED (historical evidence only, not a profit claim)";
  if (p.validation === "RESEARCH_ONLY") return "RESEARCH ONLY: NOT VALIDATED";
  return "NOT VALIDATED";
}

export function validatePick(input: PickInput): string[] {
  const errs: string[] = [];
  if (typeof input.instrument !== "string" || input.instrument.trim().length < 2) errs.push("instrument required");
  if (!SOURCES.includes(input.source)) errs.push("source must be MOCK, LIVE or RESEARCH");
  if (input.direction !== "LONG" && input.direction !== "SHORT") errs.push("direction must be LONG or SHORT");
  if (input.entry != null && !(input.entry > 0)) errs.push("entry must be positive");
  if (input.quantity != null && (typeof input.quantity !== "number" || !Number.isFinite(input.quantity) || !Number.isInteger(input.quantity) || input.quantity <= 0)) {
    errs.push("quantity must be a positive integer");
  }
  if (input.stopLoss != null && !(input.stopLoss > 0)) errs.push("stopLoss must be positive");
  if (input.entry != null && input.stopLoss != null) {
    if (input.direction === "LONG" && input.stopLoss >= input.entry) errs.push("LONG stop must be below entry");
    if (input.direction === "SHORT" && input.stopLoss <= input.entry) errs.push("SHORT stop must be above entry");
  }
  if (input.validation === "VALIDATED") errs.push("a pick cannot be saved as VALIDATED by a user; validation is set by a registered protocol only");
  return errs;
}

// Persistence: a single JSON file, written atomically. The path is supplied by the caller (never the journal path).
export function defaultSavedPicksFile(): string {
  if (process.env.SAVED_PICKS_FILE) return process.env.SAVED_PICKS_FILE;
  const isTest =
    process.env.NODE_ENV === "test" ||
    process.argv.some((a) => a.includes(".test.") || a.includes("/test/") || a.includes("test-runner"));
  return path.join(process.cwd(), isTest ? ".test-data" : ".data", "saved-picks", "picks.json");
}

export function findSwingPickMatch(
  picks: SavedPick[],
  swingPick: { symbol: string; referenceEntry: number; stopLoss: number; target: number; signalDate?: string }
): SavedPick | null {
  const sym = swingPick.symbol.trim().toUpperCase();
  const signalTag = swingPick.signalDate ? `Signal ${swingPick.signalDate}` : null;
  for (let i = picks.length - 1; i >= 0; i--) {
    const p = picks[i];
    if (p.instrument.trim().toUpperCase() !== sym || p.instrumentType !== "STOCK" || p.direction !== "LONG") {
      continue;
    }
    const isSwing = (p.note ?? "").toLowerCase().includes("swing");
    if (!isSwing) continue;
    if (signalTag && (p.note ?? "").includes(signalTag)) return p;
    if (
      p.entry === swingPick.referenceEntry &&
      p.stopLoss === swingPick.stopLoss &&
      p.targets?.[0] === swingPick.target
    ) {
      return p;
    }
  }
  return null;
}

export function loadPicks(file: string): SavedPick[] {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data) ? (data as SavedPick[]) : [];
  } catch {
    return [];
  }
}

// Identity of a saved card: the same instrument, direction, levels and source saved on the same IST day is a duplicate.
export function duplicateKey(p: Pick<SavedPick, "instrument" | "instrumentType" | "direction" | "entry" | "stopLoss" | "targets" | "source">, savedAt: string): string {
  return [p.instrument.trim().toUpperCase(), p.instrumentType, p.direction, p.entry ?? "", p.stopLoss ?? "", (p.targets ?? []).join("|"), p.source, istDay(new Date(savedAt))].join("#");
}

export type SaveResult =
  | { ok: true; pick: SavedPick }
  | { ok: false; errors: string[] }
  | { ok: false; duplicate: true; existing: SavedPick };

export function savePick(file: string, input: PickInput, now = new Date()): SaveResult {
  const errors = validatePick(input);
  if (errors.length) return { ok: false, errors };
  const savedAt = now.toISOString();
  const all = loadPicks(file);
  const key = duplicateKey(input, savedAt);
  const existing = all.find((p) => duplicateKey(p, p.savedAt) === key);
  if (existing) return { ok: false, duplicate: true, existing };
  const pick: SavedPick = {
    ...input,
    validation: input.validation ?? "NOT_VALIDATED",
    id: `pick-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt,
  };
  all.push(pick);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, file);
  return { ok: true, pick };
}

export function removePick(file: string, id: string): boolean {
  const all = loadPicks(file);
  const next = all.filter((p) => p.id !== id);
  if (next.length === all.length) return false;
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return true;
}

export type UpdatePickFillResult =
  | { ok: true; pick: SavedPick }
  | { ok: false; error: string; status: number };

export function updatePickFill(
  file: string,
  id: string,
  patch: { entry?: number | null; quantity?: number | null },
): UpdatePickFillResult {
  const all = loadPicks(file);
  const idx = all.findIndex((p) => p.id === id);
  if (idx === -1) return { ok: false, error: "not found", status: 404 };

  const current = all[idx];
  const nextEntry = patch.entry !== undefined ? patch.entry : current.entry ?? null;
  const nextQuantity = patch.quantity !== undefined ? patch.quantity : current.quantity ?? null;

  if (nextEntry != null && (typeof nextEntry !== "number" || !Number.isFinite(nextEntry) || nextEntry <= 0)) {
    return { ok: false, error: "entry must be positive", status: 422 };
  }
  if (
    nextQuantity != null &&
    (typeof nextQuantity !== "number" || !Number.isFinite(nextQuantity) || !Number.isInteger(nextQuantity) || nextQuantity <= 0)
  ) {
    return { ok: false, error: "quantity must be a positive integer", status: 422 };
  }
  if (nextEntry != null && current.stopLoss != null) {
    if (current.direction === "LONG" && current.stopLoss >= nextEntry) {
      return { ok: false, error: "LONG stop must be below entry", status: 422 };
    }
    if (current.direction === "SHORT" && current.stopLoss <= nextEntry) {
      return { ok: false, error: "SHORT stop must be above entry", status: 422 };
    }
  }

  const updated: SavedPick = {
    ...current,
    entry: nextEntry,
    quantity: nextQuantity,
  };
  all[idx] = updated;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, file);
  return { ok: true, pick: updated };
}

/**
 * Removes completed picks from the storage file atomically.
 * Returns the removed picks and remaining active picks.
 */
export function removeCompletedPicks(file: string, now = new Date()): { removed: SavedPick[]; remaining: SavedPick[] } {
  const all = loadPicks(file);
  const remaining = all.filter((p) => !isPickCompleted(p, now));
  const removed = all.filter((p) => isPickCompleted(p, now));

  if (removed.length > 0) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(remaining, null, 2));
    fs.renameSync(tmp, file);
  }

  return { removed, remaining };
}


