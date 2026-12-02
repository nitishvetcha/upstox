// Durable Supabase checkpoint & hydration for Saved Picks (research watchlist).
// Never mutates the recommendation journal. Picks are only removed by explicit removedIds (user Delete).
import * as fs from "node:fs";
import * as path from "node:path";
import { loadPicks, type SavedPick } from "../savedPicks.ts";
import {
  loadSavedPicksSnapshot,
  saveSavedPicksSnapshot,
  supabaseEnabled,
} from "./supabasePersistence.ts";

export interface RemoteIo {
  enabled: () => boolean;
  load: () => Promise<unknown[] | null>; // null = Supabase unavailable
  save: (picks: unknown[]) => Promise<boolean>;
}
const defaultIo: RemoteIo = { enabled: supabaseEnabled, load: loadSavedPicksSnapshot, save: saveSavedPicksSnapshot };

const isSavedPick = (item: unknown): item is SavedPick =>
  Boolean(item) &&
  typeof item === "object" &&
  typeof (item as SavedPick).id === "string" &&
  typeof (item as SavedPick).instrument === "string";

// Union by id. Local wins on a conflict. Nothing is dropped here: removal is explicit.
export function mergePicksById(local: SavedPick[], remote: unknown[]): SavedPick[] {
  const byId = new Map<string, SavedPick>();
  for (const p of remote) if (isSavedPick(p)) byId.set(p.id, p);
  for (const p of local) byId.set(p.id, p);
  return [...byId.values()];
}

function writeLocal(file: string, picks: SavedPick[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(picks, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * Folds Supabase picks into the local file before the first read or write of this process.
 * Works whatever the boot order (a cron write may create the local file first), so it no longer
 * depends on the local file being absent. A failed load is retried on the next call.
 */
let hydration: Promise<boolean> | null = null;
export function restoreSavedPicksIfMissing(file: string, io: RemoteIo = defaultIo): Promise<boolean> {
  hydration ??= hydrate(file, io).then((done) => {
    if (!done) hydration = null;
    return done;
  });
  return hydration;
}

async function hydrate(file: string, io: RemoteIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load();
  if (!remote) return false;
  const local = loadPicks(file);
  const merged = mergePicksById(local, remote);
  if (merged.length === local.length) return true;
  writeLocal(file, merged);
  return true;
}

export function resetSavedPicksHydration(): void {
  hydration = null;
}

/**
 * Writes the union of local and Supabase picks. Refuses to write when Supabase cannot be read,
 * so an empty or unhydrated local array can never replace the remote copy.
 */
export async function checkpointSavedPicks(
  picks: SavedPick[],
  removedIds: string[] = [],
  io: RemoteIo = defaultIo,
): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load();
  if (!remote) return false;
  const merged = mergePicksById(picks, remote).filter((p) => !removedIds.includes(p.id));
  return io.save(merged);
}
