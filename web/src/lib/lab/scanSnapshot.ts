// Keeps the Strategy Lab scan diagnostics (scanStatus.ts) across restarts: a local copy in .data/ and a durable copy in
// the Supabase durable state. Both are best-effort: a write or read fault never blocks a scan, and an unreadable copy
// changes nothing in memory.
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../dataRoot.ts";
import { durableIo, type DurableIo } from "../services/durableState.ts";
import { labScanSnapshot, restoreLabScanSnapshot, type ExecV1ScanDay, type LabScanSnapshot } from "./scanStatus.ts";

export const LAB_SCAN_DURABLE = "lab_scan_status";
const DURABLE_EVERY_MS = 5 * 60_000;

export function labScanFile(): string {
  return path.join(dataRoot(), "lab-scan-status.json");
}

// Stored data is untrusted: only a snapshot with the expected shape is restored.
export function parseLabScanSnapshot(raw: unknown): LabScanSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<LabScanSnapshot>;
  if (typeof s.at !== "string" || !Number.isFinite(Date.parse(s.at))) return null;
  if (!Array.isArray(s.readiness) || !s.readiness.every((r) => r && typeof r.index === "string" && typeof r.timeframe === "string")) return null;
  const dailyContext = Array.isArray(s.dailyContext) ? s.dailyContext.filter((r) => r && typeof r.index === "string") : [];
  const sb = s.spreadBlocks;
  const spreadBlocks = sb && typeof sb.day === "string" && Number.isFinite(sb.count) ? { day: sb.day, count: sb.count } : null;
  const ev = s.execV1 as ExecV1ScanDay | null | undefined;
  const execV1 = ev && typeof ev.day === "string" && Number.isFinite(ev.evaluated) && Number.isFinite(ev.passed) && ev.reasons && typeof ev.reasons === "object" ? ev : null;
  return { at: s.at, readiness: s.readiness, dailyContext, spreadBlocks, execV1 };
}

let savedLocalAt: string | null = null;
let savedDurable: { at: string; ms: number } | null = null;

// Called once per paper cycle. The local file follows every new scan; the durable copy at most every 5 minutes while
// NSE is open, and at once after the close (marketOpen false) so the session's final scan is kept.
export async function persistLabScanSnapshot(opts: { nowMs: number; marketOpen: boolean; io?: DurableIo; file?: string }): Promise<{ local: boolean; durable: boolean }> {
  const snap = labScanSnapshot();
  if (!snap.at) return { local: false, durable: false };
  let local = false;
  if (snap.at !== savedLocalAt) {
    try {
      const file = opts.file ?? labScanFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(snap));
      fs.renameSync(`${file}.tmp`, file);
      savedLocalAt = snap.at;
      local = true;
    } catch {
      // best-effort: the next cycle retries
    }
  }
  const io = opts.io ?? durableIo;
  let durable = false;
  const due = savedDurable?.at !== snap.at && (!savedDurable || !opts.marketOpen || opts.nowMs - savedDurable.ms >= DURABLE_EVERY_MS);
  if (due && io.enabled()) {
    durable = await io.save(LAB_SCAN_DURABLE, snap).catch(() => false);
    if (durable) savedDurable = { at: snap.at, ms: opts.nowMs };
  }
  return { local, durable };
}

// Boot-time restore: the local file, then the durable copy; the newest scan wins (restoreLabScanSnapshot).
export async function hydrateLabScanSnapshot(io: DurableIo = durableIo, file = labScanFile()): Promise<boolean> {
  let restored = false;
  try {
    const local = parseLabScanSnapshot(JSON.parse(fs.readFileSync(file, "utf8")));
    if (local) restored = restoreLabScanSnapshot(local) || restored;
  } catch {
    // no local copy (fresh disk after a redeploy) or unreadable: fall through to the durable copy
  }
  if (io.enabled()) {
    const remote = await io.load(LAB_SCAN_DURABLE).catch(() => ({ ok: false as const }));
    const parsed = remote.ok ? parseLabScanSnapshot(remote.value) : null;
    if (parsed) restored = restoreLabScanSnapshot(parsed) || restored;
  }
  return restored;
}

export function _resetLabScanPersistForTesting(): void {
  savedLocalAt = null;
  savedDurable = null;
}
