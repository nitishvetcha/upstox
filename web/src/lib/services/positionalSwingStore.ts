// The latest Positional-Momentum-V1 snapshot. The 15:40 digest computes the screen once a day and writes it here;
// /overview reads it, so the home page never runs a universe scan of its own on page load.
import * as fs from "node:fs";
import * as path from "node:path";
import type { PositionalSnapshot } from "./positionalSwingLane.ts";

export const POSITIONAL_SNAPSHOT_FILE =
  process.env.POSITIONAL_SNAPSHOT_FILE ?? path.join(process.cwd(), ".data", "positional-swing-snapshot.json");

export function savePositionalSnapshot(snap: PositionalSnapshot, file = POSITIONAL_SNAPSHOT_FILE): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(snap, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

// A missing or unreadable snapshot reads as null: the card then says it has nothing yet rather than inventing a regime.
export function readPositionalSnapshot(file = POSITIONAL_SNAPSHOT_FILE): PositionalSnapshot | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PositionalSnapshot>;
    if (typeof parsed?.generatedAt !== "string" || !Array.isArray(parsed?.picks)) return null;
    return parsed as PositionalSnapshot;
  } catch {
    return null;
  }
}
