// The automatic paper cycle. The Render loop and the GitHub Actions backup both reach it through the cycle route, and it
// is the only place that runs collect, open, evaluate, sweep, swing EOD, monitor, sync, reconcile and checkpoint together.
//
// Rules:
//   1. Restore first. When the cloud restore failed, nothing mutates: no collect, open, evaluation, sweep, sync or checkpoint.
//   2. Each stage is isolated. A failing stage is recorded and the next stage still runs.
//   3. Sync and reconcile run in `finally`, so opportunity status follows the ledger even when an earlier stage threw.
//   4. The checkpoint runs last. Its result decides the outcome: a cycle whose cloud copy was not written is a failure.
//   5. One cycle at a time in this process. A second request gets CONFLICT instead of queueing behind the first.
//   6. Market stages run only inside an open exchange window (NSE to its 15:30 close, MCX to 23:30) with a usable Upstox
//      token. A stage that cannot run is recorded as skipped with its reason; the local stages still run.
// It places no orders. Dependencies are injected so these rules can be tested without a database or market data.
import { summarizeCollectErrors } from "./liveOpportunityCollector.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { recordPremiumObservations, tradeObservations } from "../lab/premiumObservations.ts";
import { commodityMarketStatus, istMinutes, istToday, isFullExchangeHoliday, marketStatus, MCX_REGULAR_SESSION } from "../time.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { Snapshot, UnderlyingId } from "../types.ts";
import { getSnapshotForExpiry } from "./market.ts";
import { isCommodityId, isUnderlyingId } from "./instrumentRegistry.ts";
import { runOpenFlow } from "./paperOpportunityOpenFlow.ts";
import { dispatchPendingTradeAlerts, dispatchTradeMilestones } from "./execTradeAlerts.ts";
import { runLabCollection } from "../lab/live.ts";
import { runLabAlerts } from "../lab/labAlerts.ts";
import { regimeCountsOn } from "../lab/regimeLog.ts";
import { persistLabScanSnapshot } from "../lab/scanSnapshot.ts";
import { labScanSnapshot, spreadBlocksOn } from "../lab/scanStatus.ts";
import { forgetAlert, getNotificationConfig, rememberAlert, sendTelegramMessage, wasAlertRemembered } from "./notificationService.ts";
import { getPaperOpportunity, listPaperOpportunities } from "./paperOpportunityStore.ts";
import { dispatchBuyAlert } from "./buyAlerts.ts";
import { getLiveDecision } from "./liveDecision.ts";
import { reconcileOptionOpportunities, syncLinkedOpportunities } from "./paperOpportunitySync.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { manualRealizedTodayRs, readManualTrades } from "./manualTradeLog.ts";
import { evaluateOpenSwingPositions, runDailySwingPaperHook, SWING_PAPER_STRATEGY_KEY } from "./swingPaperEodRunner.ts";
import { recordAutomationRun, supabasePersistenceIssue } from "./supabasePersistence.ts";
import { getAccessToken, tokenStatus, verifyCurrentCredentialCached } from "./upstoxAuth.ts";
import { verifyEntryCharges } from "./upstoxCharges.ts";
import { dataRoot } from "../dataRoot.ts";
import path from "node:path";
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
  // Local token state first, then the cached verification: one network check per cache window, not one per cycle.
  upstoxUsable(now: Date): Promise<boolean>;
  collect(): Promise<Response>;
  labCollect?(now: Date): Promise<{ created: string[]; errors: string[] }>;
  // Strategy Lab Telegram alerts and the scan-diagnostics snapshot. Best-effort: never fails the cycle.
  labAlerts?(now: Date): Promise<Record<string, unknown>>;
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
// A stage given a skip reason is recorded as ok with that reason, and its work is not run.
async function runStage<T>(
  stages: Record<string, StageResult>,
  name: string,
  work: () => StageResult<T> | Promise<StageResult<T>>,
  skipReason: string | null = null,
): Promise<StageResult<T>> {
  if (skipReason !== null) {
    stages[name] = { ok: true, detail: { skipped: skipReason } };
    return stages[name] as StageResult<T>;
  }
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

// The first cycle of a trading day runs at 08:50 IST, which is when the overnight closed window ends.
const WAKE_MINUTES = 8 * 60 + 50;

// Closed window: full exchange holidays (weekends included), and nights from MCX close (23:30 IST) until the 08:50 wake-up.
function isClosedWindow(now: Date): boolean {
  const { minutes } = istMinutes(now);
  return isFullExchangeHoliday(istToday(now)) || minutes >= MCX_REGULAR_SESSION.close || minutes < WAKE_MINUTES;
}

// NSE stages run only while NSE is open. Its session ends at 15:30, before the 15:45 limit, and quotes after 15:30 are
// END_OF_DAY, which the monitor never prices. MCX stages run until its 23:30 close.
export function activeWindows(now: Date): { nse: boolean; mcx: boolean } {
  return { nse: marketStatus(now) === "OPEN", mcx: commodityMarketStatus(now) === "OPEN" };
}

// Swing positions are held overnight by design and are not evaluated outside the session, so they do not count.
// Intraday stock positions do count: they must be managed until they are closed.
export function countIntradayOpen(trades: PaperTrade[]): number {
  return trades.filter((t) => t.status === "OPEN" && t.strategy !== SWING_PAPER_STRATEGY_KEY).length;
}

// Idle active cycles are recorded once per heartbeat interval. A cycle that changed anything is always recorded.
let lastIdleRecordMs = 0;
export function _resetPaperCycleForTesting(): void {
  lastIdleRecordMs = 0;
}

async function executeCycle(now: Date, deps: PaperCycleDeps): Promise<PaperCycleOutcome> {
  const id = `scheduled_${now.getTime()}`;
  // Outside trading windows with no intraday position open, the cycle makes no call at all.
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

    const windows = activeWindows(now);
    const inWindow = windows.nse || windows.mcx;
    const upstox = inWindow ? await deps.upstoxUsable(now) : false;
    const marketSkip = !inWindow ? "MARKET_CLOSED" : !upstox ? "UPSTOX_TOKEN_UNAVAILABLE" : null;
    const nseSkip = marketSkip ?? (windows.nse ? null : "NSE_CLOSED");

    const stages: Record<string, StageResult> = {};
    let createdIds: string[] = [];
    try {
      phase = "stages";
      await runStage(
        stages,
        "collect",
        async () => {
          const response = await deps.collect();
          const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          const collectErrors = Array.isArray(body.errors) ? body.errors.filter((x): x is string => typeof x === "string") : [];
          const errorSummary = summarizeCollectErrors(collectErrors);
          if (errorSummary) console.log(`[PAPER-CYCLE] Collect errors: ${errorSummary}`);
          createdIds = Array.isArray(body.createdOpenableOpportunityIds)
            ? body.createdOpenableOpportunityIds.filter((x): x is string => typeof x === "string")
            : [];
          return { ok: response.ok, error: response.ok ? undefined : `HTTP ${response.status}`, detail: body };
        },
        marketSkip,
      );

      // Lab signals are a separate stage: a failure here is recorded and never stops exec-v1 collection or opening.
      // Lab runs on NSE only.
      let labIds: string[] = [];
      await runStage<{ created: string[]; errors: string[] }>(
        stages,
        "labCollect",
        async () => {
          if (!deps.labCollect) return { ok: true, detail: { created: [], errors: [] } };
          const lab = await deps.labCollect(now);
          labIds = lab.created;
          return { ok: lab.errors.length === 0, error: lab.errors.length > 0 ? "LAB_COLLECT_FAILED" : undefined, detail: lab };
        },
        nseSkip,
      );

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

      await runStage(
        stages,
        "evaluate",
        async () => {
          const result = await deps.evaluateOptions(now);
          return { ok: result.errors.length === 0, error: result.errors.length > 0 ? "EVALUATE_FAILED" : undefined, detail: result };
        },
        marketSkip,
      );

      const sweep = await runStage(stages, "sweep", () => {
        const result = deps.sweepDeadlines(now);
        return { ok: result.errors.length === 0, error: result.errors.length > 0 ? "SWEEP_FAILED" : undefined, detail: result };
      });
      // The sweep changed the ledger: checkpoint it now rather than at the end of the cycle.
      if ((sweep.detail?.closed ?? 0) > 0) await checkpointNow(deps);

      if (windows.nse) {
        await runStage(
          stages,
          "swingEvaluate",
          async () => {
            await deps.evaluateSwing(now);
            return { ok: true };
          },
          nseSkip,
        );
      }

      await runStage(
        stages,
        "monitor",
        async () => {
          const response = await deps.monitor();
          const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          return { ok: response.ok, error: response.ok ? undefined : `HTTP ${response.status}`, detail: body };
        },
        marketSkip,
      );

      await runStage(stages, "swingEod", async () => ({ ok: true, detail: await deps.swingEod(now) }), marketSkip);
    } finally {
      await runStage(stages, "sync", () => ({ ok: true, detail: { linked: deps.syncLinked() } }));
      await runStage(stages, "reconcile", () => ({ ok: true, detail: { closed: deps.reconcileOptions(now) } }));
    }
    // A Telegram or disk fault in the lab alerts is recorded in its detail and never marks the cycle PARTIAL.
    const labAlerts = deps.labAlerts;
    if (labAlerts) {
      await runStage(stages, "labAlerts", async () => ({
        ok: true,
        detail: await labAlerts(now).catch((err) => ({ error: err instanceof Error ? err.message : String(err) })),
      }));
    }

    const checkpointResult = await checkpointNow(deps);
    const checkpointed = checkpointResult.ok;
    stages.checkpoint = {
      ok: checkpointed,
      detail: {
        checkpointBytes: checkpointResult.bytes ?? 0,
        ...(checkpointResult.skippedUnchanged !== undefined ? { skippedUnchanged: checkpointResult.skippedUnchanged } : {}),
        ...(checkpointResult.prunedOpportunities !== undefined ? { prunedOpportunities: checkpointResult.prunedOpportunities } : {}),
      },
      error: checkpointed ? undefined : "CHECKPOINT_UNAVAILABLE",
    };
    const failedStages = Object.keys(stages).filter((name) => !stages[name]!.ok);
    const telemetry = {
      restoredFromCache: restore.restoredFromCache === true,
      checkpointBytes: checkpointResult.bytes ?? 0,
      skippedUnchanged: checkpointResult.skippedUnchanged === true,
    };
    const body = {
      collect: stages.collect?.detail,
      monitor: stages.monitor?.detail,
      swingEod: stages.swingEod?.detail,
      recovery: restore,
      checkpointed,
      telemetry,
      marketWindows: windows,
      upstoxUsable: inWindow ? upstox : null,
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

// One compact premium row per option leg of each open lab trade on this underlying. Local file only, never the ledger or
// the Supabase checkpoint, and best-effort: a write fault is logged and the cycle carries on.
export function observeLabTradePremiums(snapshot: Snapshot, underlying: string, trades: PaperTrade[], now: Date): void {
  try {
    recordPremiumObservations(tradeObservations(snapshot, underlying, trades, now), now);
  } catch (err) {
    logEvent("warn", "lab_premium_trade_record_failed", { underlying, error: err instanceof Error ? err.message : String(err) });
  }
}

export function defaultPaperCycleDeps(): PaperCycleDeps {
  const operator = { authorization: `Bearer ${process.env.OPERATOR_TOKEN ?? ""}` };
  return {
    restore: () => restorePaperValidationState(),
    openPositions: () => countIntradayOpen(getPaperTradingEngine().getTrades()),
    upstoxUsable: async (now) => {
      // No stored credential: no network call at all. A stored one is verified through the cache.
      if ((await tokenStatus(now)).status !== "CONFIGURED_UNVERIFIED") return false;
      return (await verifyCurrentCredentialCached(now)).status === "VERIFIED_CONNECTED";
    },
    // The route modules load on first use: they import aliased app code that only the Next build resolves.
    collect: async () => {
      const { POST } = await import("../../app/api/paper-opportunities/collect/route.ts");
      return POST(new Request("http://internal/api/paper-opportunities/collect", { method: "POST", headers: operator }));
    },
    monitor: async () => {
      const { POST } = await import("../../app/api/paper-opportunities/monitor/route.ts");
      return POST(new Request("http://internal/api/paper-opportunities/monitor", { method: "POST", headers: operator }));
    },
    open: (opportunityId) => runOpenFlow(opportunityId).then((result) => { void verifyOpenedCharges(opportunityId); return result; }),
    labCollect: (now) => runLabCollection(now),
    labAlerts: async (now) => {
      const snapshot = await persistLabScanSnapshot({ nowMs: now.getTime(), marketOpen: activeWindows(now).nse });
      const cfg = getNotificationConfig();
      const scan = labScanSnapshot();
      const alerts = await runLabAlerts({
        now,
        trades: getPaperTradingEngine().getTrades(),
        opportunity: (id) => getPaperOpportunity(id),
        readiness: scan.readiness,
        dailyContext: scan.dailyContext,
        spreadBlocks: (day) => spreadBlocksOn(day),
        regime: (day) => regimeCountsOn(day),
        claim: (key) => {
          if (!cfg.enabled || wasAlertRemembered(key)) return false;
          rememberAlert(key, now.getTime());
          return true;
        },
        release: (key) => forgetAlert(key),
        manualRealizedRs: () => manualRealizedTodayRs(readManualTrades(), now),
    markEntryAnnounced: (tradeId) => getPaperTradingEngine().recordAlertStatus(tradeId, "entryAlertStatus", "SENT"),
        // shortcut: trades opened before entryAlertStatus was recorded still rely on the 24h entry claim (ALERT_RETENTION_MS); they lose exit alerts after a day. Remove once no such trade is open.
        announced: (key) => wasAlertRemembered(key),
        send: async (text) => (await sendTelegramMessage(text, cfg)).success,
      });
      const engine = getPaperTradingEngine();
      const buys = await dispatchBuyAlert({
        now,
        opportunities: listPaperOpportunities(),
        trades: engine.getTrades(),
        decision: (indexes) => getLiveDecision(indexes),
        claim: (key) => {
          if (!cfg.enabled || wasAlertRemembered(key)) return false;
          rememberAlert(key, now.getTime());
          return true;
        },
        release: (key) => forgetAlert(key),
        markAnnounced: (t) => {
          engine.recordAlertStatus(t.id, "entryAlertStatus", "SENT");
          if (t.strategyProfile !== "lab-options-runner") engine.recordEntryBuy(t.id); // milestones are Exec-V1 only
        },
        send: async (text) => (await sendTelegramMessage(text, cfg)).success,
      });
      return { snapshot, ...alerts, buys };
    },
    evaluateOptions: async (now) => {
      const engine = getPaperTradingEngine();
      const windows = activeWindows(now);
      // One pass per underlying and expiry: a trade rolled to the next expiry needs that expiry's chain.
      const books = [...new Map(
        engine
          .getTrades()
          .filter((t) => t.status === "OPEN" && t.instrumentType !== "STOCK" && isUnderlyingId(String(t.index)))
          .map((t) => [`${t.index}|${t.expiry}`, { underlying: String(t.index) as UnderlyingId, expiry: t.expiry }] as const),
      ).values()].filter((b) => (isCommodityId(b.underlying) ? windows.mcx : windows.nse));
      const errors: string[] = [];
      let evaluated = 0;
      for (const { underlying, expiry } of books) {
        const snap = await getSnapshotForExpiry(underlying, expiry).catch(() => null);
        if (snap) {
          // Before evaluation, so a lab trade closed this cycle still keeps its last quote.
          observeLabTradePremiums(snap, underlying, engine.getTrades().filter((t) => t.expiry === expiry), now);
          const result = engine.evaluateOpenTrades(snap, now, expiry);
          if (result.ok) {
            evaluated++;
          } else {
            errors.push(underlying);
            logEvent("error", "paper_cycle_evaluate_failed", { underlying, error: result.error });
          }
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      // Runs every cycle, not only with open underlyings, so a deadline-swept exit is announced on the next tick.
      await dispatchPendingTradeAlerts(engine, now);
      await dispatchTradeMilestones(engine, now);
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

// Advisory: checks the entry we just opened against Upstox's own charges and margin, appending to
// .data/charges-verification.jsonl. It never blocks, changes or re-prices a trade; every failure is swallowed.
async function verifyOpenedCharges(opportunityId: string): Promise<void> {
  try {
    const tradeId = getPaperOpportunity(opportunityId)?.openedPaperTradeId;
    const trade = tradeId ? getPaperTradingEngine().getTrades().find((t) => t.id === tradeId) : undefined;
    const leg = trade?.legs.find((l) => l.side === "BUY" && l.instrumentKey);
    if (!trade || !leg?.instrumentKey) return;
    const token = await getAccessToken().catch(() => null);
    if (!token) return;
    await verifyEntryCharges({
      token,
      tradeId: trade.id,
      order: { instrumentKey: leg.instrumentKey, quantity: trade.quantity, price: leg.entryFillPrice, side: "BUY" },
      logFile: path.join(dataRoot(), "charges-verification.jsonl"),
    });
  } catch {
    // advisory only
  }
}
