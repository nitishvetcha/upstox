// Cloud checkpoint/recovery for paper validation evidence. It never places orders.
// Postgres is optional in local/test environments; on Render, DATABASE_URL makes it
// the recovery source whenever an ephemeral instance starts with an empty local ledger.
import { getPaperTradingEngine } from "./paperStore.ts";
import { savePaperLedger } from "./paperLedgerStore.ts";
import {
  listPaperOpportunities,
  savePaperOpportunity,
} from "./paperOpportunityStore.ts";
import {
  loadPaperValidationSnapshot,
  savePaperValidationSnapshot,
  supabaseEnabled,
} from "./supabasePersistence.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_SETTLEMENT_DIR } from "./settlementIngestion.ts";
import { durableIo, type DurableIo } from "./durableState.ts";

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
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    if (!/^[\w.-]+\.jsonl?$/.test(name) || name in local) continue;
    fs.writeFileSync(path.join(dir, name), text, "utf8");
    written++;
  }
  return written;
}

export type PaperValidationPersistenceResult = {
  enabled: boolean;
  restoredTrades: number;
  restoredOpportunities: number;
  snapshotUpdatedAt?: string;
};

export async function restorePaperValidationState(): Promise<PaperValidationPersistenceResult> {
  if (!supabaseEnabled()) return { enabled: false, restoredTrades: 0, restoredOpportunities: 0 };
  await restoreSettlementEvidence().catch(() => 0);
  const snapshot = await loadPaperValidationSnapshot();
  if (!snapshot) return { enabled: true, restoredTrades: 0, restoredOpportunities: 0 };

  const engine = getPaperTradingEngine();
  let restoredTrades = 0;
  let restoredOpportunities = 0;

  // Never overwrite a non-empty local ledger: it may contain newer writes during a
  // live cycle. Empty means a fresh Render process after ephemeral-disk loss.
  if (engine.getTrades().length === 0 && snapshot.trades.length > 0) {
    try {
      savePaperLedger(snapshot.trades, snapshot.events);
      engine.setTrades(snapshot.trades, snapshot.events);
      restoredTrades = snapshot.trades.length;
    } catch {
      // Keep the engine fail-safe: a corrupt cloud snapshot must not be loaded.
    }
  }

  if (listPaperOpportunities().length === 0 && snapshot.opportunities.length > 0) {
    for (const opportunity of snapshot.opportunities) {
      try {
        savePaperOpportunity(opportunity);
        restoredOpportunities++;
      } catch {
        // Restore remaining records; the scheduled checkpoint will retry safely.
      }
    }
  }

  return { enabled: true, restoredTrades, restoredOpportunities, snapshotUpdatedAt: snapshot.updatedAt };
}

export async function checkpointPaperValidationState(): Promise<boolean> {
  if (!supabaseEnabled()) return false;
  const engine = getPaperTradingEngine();
  const paper = await savePaperValidationSnapshot(
    engine.getTrades(),
    engine.getEvents(),
    listPaperOpportunities(),
  );
  const settlement = await checkpointSettlementEvidence().catch(() => false);
  return paper && settlement;
}

// Checkpoints run one at a time. Each snapshot is read when its turn comes, so an older snapshot can never land after
// a newer one when an open, a sweep and the cycle checkpoint overlap.
let checkpointQueue: Promise<boolean> = Promise.resolve(true);
export function checkpointPaperValidationStateSerialized(): Promise<boolean> {
  const next = checkpointQueue.then(() => checkpointPaperValidationState()).catch(() => false);
  checkpointQueue = next;
  return next;
}
