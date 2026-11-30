// Durable Supabase checkpoint & cold-boot restore for Saved Picks (research watchlist).
// Never mutates the recommendation journal.
import * as fs from "node:fs";
import * as path from "node:path";
import { loadPicks, type SavedPick } from "../savedPicks.ts";
import {
  loadSavedPicksSnapshot,
  saveSavedPicksSnapshot,
  supabaseEnabled,
} from "./supabasePersistence.ts";

export async function checkpointSavedPicks(picks: SavedPick[]): Promise<boolean> {
  if (!supabaseEnabled()) return false;
  return saveSavedPicksSnapshot(picks);
}

/**
 * On fresh ephemeral container boot (local picks file does not exist yet),
 * restores saved picks from Supabase so saved Swing v1 checks and watchlist picks
 * survive Render restarts. Never resurrects picks if local file already exists (`[]`).
 */
export async function restoreSavedPicksIfMissing(file: string): Promise<boolean> {
  if (!supabaseEnabled()) return false;
  if (fs.existsSync(file)) return false;

  const remote = await loadSavedPicksSnapshot();
  if (!remote || remote.length === 0) return false;

  const valid = remote.filter(
    (item): item is SavedPick =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SavedPick).id === "string" &&
      typeof (item as SavedPick).instrument === "string",
  );
  if (valid.length === 0) return false;

  // Double-check file was not concurrently created while awaiting Postgres
  if (loadPicks(file).length > 0 || fs.existsSync(file)) return false;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(valid, null, 2));
  fs.renameSync(tmp, file);
  return true;
}
