// Cloud checkpoint/recovery for paper validation evidence. It never places orders.
// Postgres is optional in local/test environments; on Render, DATABASE_URL makes it the recovery source whenever an
// ephemeral instance starts with an empty local ledger.
//
// Safety rules, in order of importance:
//   1. Nothing is written to the cloud before a restore in this process has succeeded (or found no row).
//   2. A failed restore blocks both checkpoints and new trades until a later restore succeeds.
//   3. Restore merges, it never replaces a newer local state: the ledger is adopted only when the cloud history extends
//      the local one, and opportunities are merged by id (newer updatedAt wins).
//   4. Writes are compare-and-swap on the stored updated_at. A checkpoint that lowers the trade count, or drops an opportunity
//      protected at restore, is refused.
import { getPaperTradingEngine } from "./paperStore.ts";
import { sameLedgerEvent, savePaperLedger, validateLedgerConsistency } from "./paperLedgerStore.ts";
import {
  listPaperOpportunities,
  savePaperOpportunity,
  type PaperOpportunity,
} from "./paperOpportunityStore.ts";
import {
  loadPaperValidationSnapshot,
  loadPaperValidationVersion,
  savePaperValidationSnapshot,
  supabaseEnabled,
} from "./supabasePersistence.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { DEFAULT_SETTLEMENT_DIR } from "./settlementIngestion.ts";
import { durableIo, type DurableIo } from "./durableState.ts";
import { logEvent } from "../ops/structuredLog.ts";
import type { PaperTrade, PaperTradeEvent } from "../paperTypes.ts";

export const SETTLEMENT_EVIDENCE_DURABLE = "settlement_evidence";

// Settlement evidence is text only (settlement_*, meta_*, revisions, quarantine and audit logs). Raw archives are
// not mirrored: the verified records and their hashes are the evidence that readiness depends on.
export function readSettlementFiles(dir = DEFAULT_SETTLEMENT_DIR): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(json|jsonl)$/.test(name)) continue;
    out[name] = fs.readFileSync(path.join(dir, name), "utf8");
  }
  return out;
}

// Content hash of the local settlement files. A checkpoint is skipped while it matches the last one this process wrote.
function settlementFingerprint(files: Record<string, string>): string {
  return createHash("sha256").update(canonicalJson(files)).digest("hex");
}

// Union with the durable copy (local wins). Refuses to write when the durable copy cannot be read.
export async function checkpointSettlementEvidence(dir = DEFAULT_SETTLEMENT_DIR, io: DurableIo = durableIo): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(SETTLEMENT_EVIDENCE_DURABLE);
  if (!remote.ok) return false;
  const remoteFiles = (remote.value as { files?: Record<string, string> } | null)?.files ?? {};
  return io.save(SETTLEMENT_EVIDENCE_DURABLE, { files: { ...remoteFiles, ...readSettlementFiles(dir) } });
}

// Restore: write back only files that are missing locally. Never overwrites a local record.
export async function restoreSettlementEvidence(dir = DEFAULT_SETTLEMENT_DIR, io: DurableIo = durableIo): Promise<number> {
  if (!io.enabled()) return 0;
  const remote = await io.load(SETTLEMENT_EVIDENCE_DURABLE);
  if (!remote.ok) return 0;
  const files = (remote.value as { files?: Record<string, string> } | null)?.files ?? {};
  const local = readSettlementFiles(dir);
  let written = 0;
  for (const [name, text] of Object.entries(files)) {
    if (!/^[\w.-]+\.jsonl?$/.test(name) || name in local) continue;
    // Created only when a file is written, so a restore with nothing missing leaves no empty folder behind.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, "utf8");
    written++;
  }
  return written;
}

export const CHECKPOINT_HEARTBEAT_MS = 30 * 60 * 1000;
// Each write uploads the whole state (megabytes), and live prices change it every minute, which used tens of GB a month.
// A trade opening, closing or adding an event is written at once; anything else (price marks, new or updated signals)
// waits up to this long. shortcut: a crash can lose up to 15 minutes of signal records and marks, never a trade; send
// only the changed rows if that matters.
export const CHECKPOINT_MIN_INTERVAL_MS = 15 * 60 * 1000;
// Cadence of the cloud version check (updated_at only) for a process already restored. Multi-writer safety comes from this
// check together with the compare-and-swap write.
export const RESTORE_VERSION_CHECK_MS = 5 * 60 * 1000;
export const HOT_OPPORTUNITY_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const PRUNABLE_UNOPENED_STATUSES = new Set([
  "EOD_UNPRICED",
  "INVALIDATED",
  "EXPIRED",
  "TARGET1_HIT",
  "STOP_HIT",
]);

export function pruneHotValidationOpportunities(
  opportunities: PaperOpportunity[],
  nowMs = Date.now(),
): PaperOpportunity[] {
  return opportunities.filter((opp) => {
    if ((opp.openedPaperTradeId ?? null) !== null) return true;
    if (!PRUNABLE_UNOPENED_STATUSES.has(opp.status)) return true;
    const refMs = Date.parse(opp.closedAt ?? opp.updatedAt ?? opp.createdAt);
    if (!Number.isFinite(refMs)) return true;
    return nowMs - refMs <= HOT_OPPORTUNITY_MAX_AGE_MS;
  });
}

// Keys sorted at every depth. A JSONB round trip returns the same objects with their keys reordered, and the raw JSON
// would then hash differently, so an unchanged state would be rewritten on every cycle.
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function computeValidationStateFingerprint(
  trades: PaperTrade[],
  events: PaperTradeEvent[],
  opportunities: PaperOpportunity[],
): string {
  const sortedOpportunities = [...opportunities].sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256")
    .update(canonicalJson({ trades, events, opportunities: sortedOpportunities }))
    .digest("hex");
}

// ── Persistence state for this process ─────────────────────────────────────────

type RestoreStatus = "PENDING" | "RESTORED" | "FAILED";
interface StoredCounts {
  trades: number;
  // Opportunities the stored state holds, after pruning at the baseline. Aging out of the window is not a loss; a missing one is.
  protectedIds: string[];
  updatedAtRaw: string | null;
  fingerprint: string | null;
  lastWriteAtMs: number;
  // Trade and event counts of the stored row: a change here is written at once.
  ledgerKey?: string;
}
let persistence: { status: RestoreStatus; known: StoredCounts | null; reason: string | null } = {
  status: "PENDING",
  known: null,
  reason: null,
};
let lastVersionCheckMs = 0;
let settlementCheckpointedFingerprint: string | null = null;

// Why paper state may not be opened or written right now, or null when it may. Only applies when a database is configured.
export function paperPersistenceBlockedReason(): string | null {
  if (!supabaseEnabled() || persistence.status === "RESTORED") return null;
  if (persistence.status === "FAILED") return `paper state restore failed (${persistence.reason ?? "unknown"}); new trades are refused until a restore succeeds`;
  return "paper state has not been restored from the cloud yet; new trades are refused until the first restore";
}

export function _resetPaperPersistenceForTesting(): void {
  persistence = { status: "PENDING", known: null, reason: null };
  checkpointQueue = Promise.resolve({ ok: true });
  lastVersionCheckMs = 0;
  settlementCheckpointedFingerprint = null;
}

export type PaperValidationPersistenceResult = {
  enabled: boolean;
  status: "DISABLED" | RestoreStatus;
  restoredTrades: number;
  restoredOpportunities: number;
  reason?: string;
  snapshotUpdatedAt?: string;
  // True when this restore was served from the in-memory state, with no full row read.
  restoredFromCache?: boolean;
};

// Event histories are compared by prefix. The longer history is newer when the shorter one is a prefix of it.
// Anything else means two writers diverged: that is reported, never merged.
function planLedgerRestore(local: PaperTradeEvent[], cloud: PaperTradeEvent[]): "ADOPT" | "KEEP" | "DIVERGED" {
  const shared = Math.min(local.length, cloud.length);
  for (let i = 0; i < shared; i++) {
    const a = local[i]!;
    const b = cloud[i]!;
    const same = a.eventId && b.eventId ? a.eventId === b.eventId : sameLedgerEvent(a, b);
    if (!same) return "DIVERGED";
  }
  return cloud.length > local.length ? "ADOPT" : "KEEP";
}

// Once restored, this process checkpoints its in-memory state. The cloud row is re-read only when its version token has
// changed, and that check runs at most every RESTORE_VERSION_CHECK_MS.
async function restoredFromMemory(nowMs: number): Promise<PaperValidationPersistenceResult | null> {
  const known = persistence.known;
  if (persistence.status !== "RESTORED" || !known || getPaperTradingEngine().ledgerBlockedReason) return null;
  if (nowMs - lastVersionCheckMs >= RESTORE_VERSION_CHECK_MS) {
    const version = await loadPaperValidationVersion();
    // An unreadable version falls through to the full restore, which reports the failure.
    if (!version.ok || version.updatedAtRaw !== known.updatedAtRaw) return null;
    lastVersionCheckMs = nowMs;
  }
  return { enabled: true, status: "RESTORED", restoredTrades: 0, restoredOpportunities: 0, restoredFromCache: true };
}

export async function restorePaperValidationState(nowMs = Date.now()): Promise<PaperValidationPersistenceResult> {
  if (!supabaseEnabled()) return { enabled: false, status: "DISABLED", restoredTrades: 0, restoredOpportunities: 0 };
  const fromMemory = await restoredFromMemory(nowMs);
  if (fromMemory) return fromMemory;
  settlementCheckpointedFingerprint = null;
  await restoreSettlementEvidence().catch(() => 0);

  const fail = (reason: string, detail?: string): PaperValidationPersistenceResult => {
    persistence = { status: "FAILED", known: null, reason };
    logEvent("error", "paper_state_restore_failed", { reason, detail: detail ?? null });
    return { enabled: true, status: "FAILED", restoredTrades: 0, restoredOpportunities: 0, reason };
  };

  try {
    const loaded = await loadPaperValidationSnapshot();
    if (!loaded.ok) return fail(loaded.issue);

    const engine = getPaperTradingEngine();
    // A blocked local ledger is incomplete: writing it would overwrite the cloud copy with less than it holds.
    if (engine.ledgerBlockedReason) return fail("local_ledger_blocked", engine.ledgerBlockedReason);

    const snapshot = loaded.snapshot;
    if (!snapshot) {
      // No cloud row yet: the first checkpoint creates it from whatever this process holds.
      persistence = {
        status: "RESTORED",
        known: { trades: 0, protectedIds: [], updatedAtRaw: null, fingerprint: null, lastWriteAtMs: 0, ledgerKey: "0|0" },
        reason: null,
      };
      lastVersionCheckMs = nowMs;
      return { enabled: true, status: "RESTORED", restoredTrades: 0, restoredOpportunities: 0, restoredFromCache: false };
    }

    // Ledger: adopt the cloud history only when it extends the local one. Local ahead or equal: keep local.
    const plan = planLedgerRestore(engine.getEvents(), snapshot.events);
    if (plan === "DIVERGED") return fail("ledger_divergence", "local and cloud event histories conflict");
    if (plan === "ADOPT") {
      const inconsistent = validateLedgerConsistency(snapshot.trades, snapshot.events);
      if (inconsistent) return fail("cloud_ledger_inconsistent", inconsistent);
      savePaperLedger(snapshot.trades, snapshot.events);
      engine.setTrades(snapshot.trades, snapshot.events);
    }

    // Opportunities: ID-union. A record missing locally is added; when both hold it, the newer updatedAt wins.
    const localById = new Map(listPaperOpportunities().map((o) => [o.id, o]));
    let restoredOpportunities = 0;
    for (const cloudOpp of snapshot.opportunities) {
      const local: PaperOpportunity | undefined = localById.get(cloudOpp.id);
      if (!local || (cloudOpp.updatedAt ?? "") > (local.updatedAt ?? "")) {
        savePaperOpportunity(cloudOpp);
        restoredOpportunities++;
      }
    }

    const updatedAtMs = Date.parse(snapshot.updatedAt);
    persistence = {
      status: "RESTORED",
      known: {
        trades: snapshot.trades.length,
        protectedIds: pruneHotValidationOpportunities(listPaperOpportunities(), nowMs).map((o) => o.id),
        updatedAtRaw: snapshot.updatedAtRaw,
        // The baseline is what the cloud row holds after the same prune a checkpoint applies. Without the prune here, the
        // first checkpoint after every restore would differ from the baseline and write the row again for no change.
        fingerprint: computeValidationStateFingerprint(
          snapshot.trades,
          snapshot.events,
          pruneHotValidationOpportunities(snapshot.opportunities, nowMs),
        ),
        lastWriteAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : nowMs,
        ledgerKey: `${snapshot.trades.length}|${snapshot.events.length}`,
      },
      reason: null,
    };
    lastVersionCheckMs = nowMs;
    return {
      enabled: true,
      status: "RESTORED",
      restoredTrades: plan === "ADOPT" ? snapshot.trades.length : 0,
      restoredOpportunities,
      snapshotUpdatedAt: snapshot.updatedAt,
      restoredFromCache: false,
    };
  } catch (error) {
    return fail("restore_error", error instanceof Error ? error.message : String(error));
  }
}

export interface CheckpointOptions {
  // Permits a checkpoint that lowers the stored trade or opportunity counts. Never set by the automatic cycle.
  forceReset?: boolean;
}

function refuse(reason: string): false {
  logEvent("error", "paper_state_checkpoint_refused", { reason });
  return false;
}

export interface CheckpointResult {
  ok: boolean;
  skippedUnchanged?: boolean;
  // Changed, but only in prices or signal records: held back until CHECKPOINT_MIN_INTERVAL_MS has passed.
  deferred?: boolean;
  prunedOpportunities?: number;
  // Payload bytes written to the cloud row this checkpoint; 0 when it was skipped.
  bytes?: number;
  reason?: string;
}

export async function checkpointValidationState(
  options: CheckpointOptions = {},
  nowMs = Date.now(),
): Promise<CheckpointResult> {
  if (!supabaseEnabled()) return { ok: false, reason: "supabase_disabled" };
  if (persistence.status !== "RESTORED" || !persistence.known) {
    const reason = `not restored (${persistence.status})`;
    refuse(reason);
    return { ok: false, reason };
  }

  const engine = getPaperTradingEngine();
  if (engine.ledgerBlockedReason) {
    refuse("local ledger is blocked");
    return { ok: false, reason: "local_ledger_blocked" };
  }
  const trades = engine.getTrades();
  const events = engine.getEvents();
  const allOpportunities = listPaperOpportunities();
  const opportunities = pruneHotValidationOpportunities(allOpportunities, nowMs);
  const prunedOpportunities = allOpportunities.length - opportunities.length;
  const known = persistence.known;
  // Aging out of the 48h window is intentional pruning, not a shrink. Refused: fewer trades, or a protected opportunity
  // that has vanished from the local store.
  const present = new Set(allOpportunities.map((o) => o.id));
  const missing = known.protectedIds.filter((id) => !present.has(id));
  if (!options.forceReset && (trades.length < known.trades || missing.length > 0)) {
    const reason =
      trades.length < known.trades
        ? `would lower stored trades: ${known.trades} to ${trades.length}`
        : `would drop ${missing.length} protected opportunities from the local store (first: ${missing[0]})`;
    refuse(reason);
    return { ok: false, reason };
  }

  const fingerprint = computeValidationStateFingerprint(trades, events, opportunities);
  const unchanged = known.fingerprint !== null && fingerprint === known.fingerprint;
  if (!options.forceReset && unchanged && nowMs - known.lastWriteAtMs < CHECKPOINT_HEARTBEAT_MS) {
    return { ok: true, skippedUnchanged: true, prunedOpportunities, bytes: 0 };
  }
  const ledgerKey = `${trades.length}|${events.length}`;
  if (!options.forceReset && ledgerKey === known.ledgerKey && nowMs - known.lastWriteAtMs < CHECKPOINT_MIN_INTERVAL_MS) {
    return { ok: true, skippedUnchanged: false, deferred: true, prunedOpportunities, bytes: 0 };
  }

  const saved = await savePaperValidationSnapshot(trades, events, opportunities, known.updatedAtRaw);
  if (!saved.ok) {
    if (saved.reason === "CONFLICT") {
      // Another writer changed the stored state since this process restored it. Restore again before writing.
      persistence = { status: "PENDING", known: null, reason: "write_conflict" };
      logEvent("warn", "paper_state_write_conflict", {});
    }
    return { ok: false, reason: saved.reason };
  }
  persistence.known = {
    trades: trades.length,
    protectedIds: opportunities.map((o) => o.id),
    updatedAtRaw: saved.updatedAtRaw,
    fingerprint,
    lastWriteAtMs: nowMs,
    ledgerKey,
  };
  const settlementOk = await checkpointSettlementIfChanged();
  return { ok: settlementOk, skippedUnchanged: false, prunedOpportunities, bytes: saved.bytes };
}

// Settlement files reach the durable copy only when they changed since this process last wrote them. Each write used to
// read and rewrite the whole settlement blob, and that happened on every state change.
async function checkpointSettlementIfChanged(): Promise<boolean> {
  try {
    const current = settlementFingerprint(readSettlementFiles());
    if (current === settlementCheckpointedFingerprint) return true;
    const ok = await checkpointSettlementEvidence();
    if (ok) settlementCheckpointedFingerprint = current;
    return ok;
  } catch {
    return false;
  }
}

export async function checkpointPaperValidationState(options: CheckpointOptions = {}): Promise<boolean> {
  return (await checkpointValidationState(options)).ok;
}

// Checkpoints run one at a time. Each snapshot is read when its turn comes, so an older snapshot can never land after
// a newer one when an open, a sweep and the cycle checkpoint overlap. A checkpoint that takes too long resolves false
// (the cycle reports it as unavailable), while its write still finishes in order behind the queue.
const CHECKPOINT_DEADLINE_MS = 25_000;
let checkpointQueue: Promise<CheckpointResult> = Promise.resolve({ ok: true });
export function checkpointValidationStateSerialized(options?: CheckpointOptions): Promise<CheckpointResult> {
  const run = checkpointQueue.then(() => checkpointValidationState(options)).catch((): CheckpointResult => ({ ok: false, reason: "checkpoint_exception" }));
  checkpointQueue = run;
  return withDeadline(run, CHECKPOINT_DEADLINE_MS, { ok: false, reason: "checkpoint_timeout" });
}

export async function checkpointPaperValidationStateSerialized(options?: CheckpointOptions): Promise<boolean> {
  return (await checkpointValidationStateSerialized(options)).ok;
}

function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
