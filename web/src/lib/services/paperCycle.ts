// The automatic paper cycle. The Render loop and the GitHub Actions backup both reach it through the cycle route, and it
// is the only place that runs collect, open, evaluate, sweep, swing EOD, monitor, sync, reconcile and checkpoint together.
//
// Rules:
//   1. Restore first. When the cloud restore failed, nothing mutates: no collect, open, evaluation, sweep, sync or checkpoint.
//   2. Each stage is isolated. A failing stage is recorded and the next stage still runs.
//   3. Sync and reconcile run in `finally`, so opportunity status follows the ledger even when an earlier stage threw.
//   4. The checkpoint runs last. Its result decides the outcome: a cycle whose cloud copy was not written is a failure.
//   5. One cycle at a time in this process. A second request gets CONFLICT instead of queueing behind the first.
// It places no orders. Dependencies are injected so these rules can be tested without a database or market data.
import { logEvent } from "../ops/structuredLog.ts";
import { istMinutes, marketStatus } from "../time.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { UnderlyingId } from "../types.ts";
import { getSnapshot } from "./market.ts";
import { isUnderlyingId } from "./instrumentRegistry.ts";
import { runOpenFlow } from "./paperOpportunityOpenFlow.ts";
import { runLabCollection } from "../lab/live.ts";
import { reconcileOptionOpportunities, syncLinkedOpportunities } from "./paperOpportunitySync.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { evaluateOpenSwingPositions, runDailySwingPaperHook, SWING_PAPER_STRATEGY_KEY } from "./swingPaperEodRunner.ts";
import { recordAutomationRun, supabasePersistenceIssue } from "./supabasePersistence.ts";
import {
  CHECKPOINT_HEARTBEAT_MS,
  checkpointValidationStateSerialized,
  restorePaperValidationState,
  type CheckpointResult,
  type PaperValidationPersistenceResult,
} from "./paperValidationPersistence.ts";

export type CycleStatus = "SUCCESS" | "PARTIAL" | "ERROR";

export type PaperCycleOutcome =
  | { kind: "CONFLICT" }
  | { kind: "SKIPPED_CLOSED_MARKET"; id: string }
  | { kind: "BLOCKED"; id: string; reason: string }
  | { kind: "CHECKPOINT_FAILED"; id: string; persistenceIssue: unknown }
  | { kind: "DONE"; id: string; status: "SUCCESS" | "PARTIAL"; body: Record<string, unknown> }
  | { kind: "ERROR"; id: string; stage: string };

export interface PaperCycleDeps {
  restore(): Promise<PaperValidationPersistenceResult>;
  // In-memory count, read before restore, so a closed-window cycle never touches Supabase.
  openPositions(): number;
  collect(): Promise<Response>;
  labCollect?(now: Date): Promise<{ created: string[]; errors: string[] }>;
  monitor(): Promise<Response>;
  open(opportunityId: string): Promise<unknown>;
  evaluateOptions(now: Date): Promise<{ evaluated: number; errors: string[] }>;
  sweepDeadlines(now: Date): { closed: number; errors: string[] };
  evaluateSwing(now: Date): Promise<unknown>;
  swingEod(now: Date): Promise<unknown>;
  syncLinked(): number;
  reconcileOptions(now: Date): number;
  checkpoint(): Promise<boolean | CheckpointResult>;
  persistenceIssue(): unknown;
  record(id: string, status: CycleStatus, payload: Record<string, unknown>): Promise<void>;
}

interface StageResult<T = unknown> {
  ok: boolean;
  error?: string;
  detail?: T;
}

// A stage that throws is recorded as a failure and never stops the cycle. The reason is logged, not returned.
async function runStage<T>(
  stages: Record<string, StageResult>,
  name: string,
  work: () => StageResult<T> | Promise<StageResult<T>>,
): Promise<StageResult<T>> {
  let result: StageResult<T>;
  try {
    result = await work();
  } catch (err) {
    logEvent("error", "paper_cycle_stage_failed", { stage: name, error: err instanceof Error ? err.message : String(err) });
    result = { ok: false, error: "STAGE_THREW" };
  }
  stages[name] = result;
  return result;
}

async function checkpointNow(deps: PaperCycleDeps): Promise<CheckpointResult> {
  try {
    const res = await deps.checkpoint();
    return typeof res === "boolean" ? { ok: res } : res;
  } catch {
    return { ok: false };
  }
}

// Weekends, and weekdays 00:05 to 08:49 IST. The first restore of a trading day runs at 08:50.
function isClosedWindow(now: Date): boolean {
  const { minutes, weekday } = istMinutes(now);
  return weekday === 0 || weekday === 6 || (minutes >= 5 && minutes < 530);
}

// Swing positions are held overnight by design and are not evaluated outside the session, so they do not count.
export function countIntradayOpen(trades: PaperTrade[]): number {
  return trades.filter((t) => t.status === "OPEN" && t.instrumentType !== "STOCK" && t.strategy !== SWING_PAPER_STRATEGY_KEY).length;
}

// Idle active cycles are recorded once per heartbeat interval. A cycle that changed anything is always recorded.
let lastIdleRecordMs = 0;
export function _resetPaperCycleForTesting(): void {
  lastIdleRecordMs = 0;
}

async function executeCycle(now: Date, deps: PaperCycleDeps): Promise<PaperCycleOutcome> {
  const id = `scheduled_${now.getTime()}`;
  // Outside trading hours nothing can fill or stop out. With no intraday position open, the cycle makes no call at all.
  if (isClosedWindow(now) && deps.openPositions() === 0) return { kind: "SKIPPED_CLOSED_MARKET", id };
  let phase = "restore";
  try {
    const restore = await deps.restore();
    if (restore.status === "FAILED") {
      // A cycle that cannot restore would open or overwrite trades from an incomplete local copy. It stops here.
      const reason = restore.reason ?? "unknown";
      logEvent("error", "paper_cycle_blocked", { id, reason });
      phase = "record";
      await deps.record(id, "ERROR", { error: "paper_state_restore_failed", reason, recovery: restore });
      return { kind: "BLOCKED", id, reason };
    }

    const stages: Record<string, StageResult> = {};
    let createdIds: string[] = [];
    try {
      phase = "stages";
      await runStage(stages, "collect", async () => {
        const response = await deps.collect();
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        createdIds = Array.isArray(body.createdOpenableOpportunityIds)
          ? body.createdOpenableOpportunityIds.filter((x): x is string => typeof x === "string")
          : [];
        return { ok: response.ok, error: response.ok ? undefined : `HTTP ${response.status}`, detail: body };
      });

      // Lab signals are a separate stage: a failure here is recorded and never stops exec-v1 collection or opening.
      let labIds: string[] = [];
      await runStage<{ created: string[]; errors: string[] }>(stages, "labCollect", async () => {
        if (!deps.labCollect) return { ok: true, detail: { created: [], errors: [] } };
        const lab = await deps.labCollect(now);
        labIds = lab.created;
        return { ok: lab.errors.length === 0, error: lab.errors.length > 0 ? "LAB_COLLECT_FAILED" : undefined, detail: lab };
      });

      await runStage(stages, "open", async () => {
        const failed: string[] = [];
        const labFailed: string[] = [];
        for (const oppId of createdIds) {
          try {
            await deps.open(oppId);
          } catch {
            failed.push(oppId);
          }
        }
        for (const oppId of labIds) {
          try {
            await deps.open(oppId);
          } catch {
            labFailed.push(oppId);
          }
        }
        return {
          ok: failed.length === 0 && labFailed.length === 0,
          error: failed.length > 0 || labFailed.length > 0 ? "OPEN_THREW" : undefined,
          detail: { attempted: createdIds.length, failed, labAttempted: labIds.length, labFailed },
        };
      });

      await runStage(stages, "evaluate", async () => {
        const result = await deps.evaluateOptions(now);
        return { ok: result.errors.length === 0, error: result.errors.length > 0 ? "EVALUATE_FAILED" : undefined, detail: result };
      });

      const sweep = await runStage(stages, "sweep", () => {
        const result = deps.sweepDeadlines(now);
        return { ok: result.errors.length === 0, error: result.errors.length > 0 ? "SWEEP_FAILED" : undefined, detail: result };
      });
      // The sweep changed the ledger: checkpoint it now rather than at the end of the cycle.
      if ((sweep.detail?.closed ?? 0) > 0) await checkpointNow(deps);

      if (marketStatus(now) === "OPEN") {
        await runStage(stages, "swingEvaluate", async () => {
          await deps.evaluateSwing(now);
          return { ok: true };
        });
      }

      await runStage(stages, "monitor", async () => {
        const response = await deps.monitor();
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: response.ok, error: response.ok ? undefined : `HTTP ${response.status}`, detail: body };
      });

      await runStage(stages, "swingEod", async () => ({ ok: true, detail: await deps.swingEod(now) }));
    } finally {
      await runStage(stages, "sync", () => ({ ok: true, detail: { linked: deps.syncLinked() } }));
      await runStage(stages, "reconcile", () => ({ ok: true, detail: { closed: deps.reconcileOptions(now) } }));
    }

    const checkpointResult = await checkpointNow(deps);
    const checkpointed = checkpointResult.ok;
    stages.checkpoint = {
      ok: checkpointed,
      ...(checkpointResult.skippedUnchanged !== undefined || checkpointResult.prunedOpportunities !== undefined
        ? {
            detail: {
              ...(checkpointResult.skippedUnchanged !== undefined ? { skippedUnchanged: checkpointResult.skippedUnchanged } : {}),
              ...(checkpointResult.prunedOpportunities !== undefined ? { prunedOpportunities: checkpointResult.prunedOpportunities } : {}),
            },
          }
        : {}),
      error: checkpointed ? undefined : "CHECKPOINT_UNAVAILABLE",
    };
    const failedStages = Object.keys(stages).filter((name) => !stages[name]!.ok);
    const body = {
      collect: stages.collect?.detail,
      monitor: stages.monitor?.detail,
      swingEod: stages.swingEod?.detail,
      recovery: restore,
      checkpointed,
      stages,
      failedStages,
    };

    phase = "record";
    if (!checkpointed) {
      const persistenceIssue = deps.persistenceIssue();
      logEvent("error", "paper_cycle_checkpoint_unavailable", { id, failedStages });
      await deps.record(id, "ERROR", { error: "supabase_checkpoint_unavailable", persistenceIssue, ...body });
      return { kind: "CHECKPOINT_FAILED", id, persistenceIssue };
    }
    const status = failedStages.length === 0 ? "SUCCESS" : "PARTIAL";
    if (status === "PARTIAL") logEvent("warn", "paper_cycle_partial", { id, failedStages });
    const labCreated = (stages.labCollect?.detail as { created?: string[] } | undefined)?.created?.length ?? 0;
    const updated = (stages.monitor?.detail as { updated?: number } | undefined)?.updated ?? 0;
    const closed =
      ((stages.sweep?.detail as { closed?: number } | undefined)?.closed ?? 0) +
      ((stages.reconcile?.detail as { closed?: number } | undefined)?.closed ?? 0);
    const idle =
      failedStages.length === 0 &&
      checkpointResult.skippedUnchanged === true &&
      createdIds.length === 0 &&
      labCreated === 0 &&
      updated === 0 &&
      closed === 0;
    if (!idle || now.getTime() - lastIdleRecordMs >= CHECKPOINT_HEARTBEAT_MS) {
      if (idle) lastIdleRecordMs = now.getTime();
      await deps.record(id, status, body);
    }
    return { kind: "DONE", id, status, body: { id, status, ...body } };
  } catch (err) {
    logEvent("error", "paper_cycle_failed", { id, phase, error: err instanceof Error ? err.message : String(err) });
    await deps.record(id, "ERROR", { error: "internal paper cycle request failed", phase }).catch(() => undefined);
    return { kind: "ERROR", id, stage: phase };
  }
}

let inFlight: Promise<PaperCycleOutcome> | null = null;

// Runs one cycle. A call made while another is still running is refused at once (CONFLICT).
export function runPaperCycle(now: Date = new Date(), deps: PaperCycleDeps = defaultPaperCycleDeps()): Promise<PaperCycleOutcome> {
  if (inFlight) return Promise.resolve({ kind: "CONFLICT" });
  inFlight = executeCycle(now, deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function defaultPaperCycleDeps(): PaperCycleDeps {
  const operator = { authorization: `Bearer ${process.env.OPERATOR_TOKEN ?? ""}` };
  return {
    restore: () => restorePaperValidationState(),
    openPositions: () => countIntradayOpen(getPaperTradingEngine().getTrades()),
    // The route modules load on first use: they import aliased app code that only the Next build resolves.
    collect: async () => {
      const { POST } = await import("../../app/api/paper-opportunities/collect/route.ts");
      return POST(new Request("http://internal/api/paper-opportunities/collect", { method: "POST", headers: operator }));
    },
    monitor: async () => {
      const { POST } = await import("../../app/api/paper-opportunities/monitor/route.ts");
      return POST(new Request("http://internal/api/paper-opportunities/monitor", { method: "POST", headers: operator }));
    },
    open: (opportunityId) => runOpenFlow(opportunityId),
    labCollect: (now) => runLabCollection(now),
    evaluateOptions: async (now) => {
      const engine = getPaperTradingEngine();
      const underlyings = Array.from(
        new Set(
          engine
            .getTrades()
            .filter((t) => t.status === "OPEN" && t.instrumentType !== "STOCK" && isUnderlyingId(String(t.index)))
            .map((t) => String(t.index) as UnderlyingId),
        ),
      );
      const errors: string[] = [];
      let evaluated = 0;
      for (const underlying of underlyings) {
        const snap = await getSnapshot(underlying).catch(() => null);
        if (snap) {
          const result = engine.evaluateOpenTrades(snap, now);
          if (result.ok) {
            evaluated++;
          } else {
            errors.push(underlying);
            logEvent("error", "paper_cycle_evaluate_failed", { underlying, error: result.error });
          }
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      return { evaluated, errors };
    },
    sweepDeadlines: (now) => getPaperTradingEngine().closeDeadlineTrades(now),
    evaluateSwing: (now) => evaluateOpenSwingPositions(now),
    swingEod: (now) => runDailySwingPaperHook(now),
    syncLinked: () => syncLinkedOpportunities(),
    reconcileOptions: (now) => reconcileOptionOpportunities(now),
    checkpoint: () => checkpointValidationStateSerialized(),
    persistenceIssue: () => supabasePersistenceIssue(),
    record: (id, status, payload) => recordAutomationRun(id, "PAPER_CYCLE", status, payload),
  };
}
