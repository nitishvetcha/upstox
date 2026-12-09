import { timingSafeEqual, createHash } from "node:crypto";
import { runLiveSwingScan, type SwingScanResult } from "../../../../lib/stockV2/swingLiveScanner.ts";
import { sendSwingPickAlert, sendDailyWrapHeartbeat } from "../../../../lib/services/notificationService.ts";
import { istToday } from "../../../../lib/time.ts";
import { durableIo, type DurableIo } from "../../../../lib/services/durableState.ts";

// One EOD scan per IST date. The 15:40 in-process scan and the 15:45 GitHub backup both call this route.
export interface SwingRunMarkers {
  isRun: (day: string) => Promise<boolean>;
  markRun: (day: string) => Promise<void>;
}

export const SWING_SCAN_DURABLE = "swing_scan_days";

const processDays = new Set<string>();

export function createDurableSwingMarkers(io: DurableIo = durableIo): SwingRunMarkers {
  return {
    isRun: async (day) => {
      if (processDays.has(day)) return true;
      if (!io.enabled()) return false;
      const remote = await io.load(SWING_SCAN_DURABLE);
      // An unreadable store cannot prove the day ran, so this process relies on its own marker and the per-symbol alert dedupe.
      if (!remote.ok) return false;
      const days = (remote.value as { days?: string[] } | null)?.days ?? [];
      if (days.includes(day)) processDays.add(day);
      return days.includes(day);
    },
    markRun: async (day) => {
      processDays.add(day);
      if (!io.enabled()) return;
      const remote = await io.load(SWING_SCAN_DURABLE);
      if (!remote.ok) return; // never write a day list blind
      const days = new Set([...((remote.value as { days?: string[] } | null)?.days ?? []), day]);
      await io.save(SWING_SCAN_DURABLE, { days: [...days].sort().slice(-30) });
    },
  };
}

export function resetProcessSwingRuns(): void {
  processDays.clear();
}

function equal(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest()
  );
}

export interface SwingScanCronDeps {
  scanFn?: (now?: Date) => Promise<SwingScanResult>;
  notifyFn?: typeof sendSwingPickAlert;
  wrapFn?: typeof sendDailyWrapHeartbeat;
  markers?: SwingRunMarkers;
  now?: Date;
  token?: string;
}

export async function handleSwingScan(
  request: Request,
  deps: SwingScanCronDeps = {}
): Promise<Response> {
  const token = deps.token ?? process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied || !equal(token, supplied)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const now = deps.now ?? new Date();
  const start = Date.now();
  const day = istToday(now);
  const markers = deps.markers ?? createDurableSwingMarkers();
  if (await markers.isRun(day)) {
    return Response.json({ ok: true, status: "ALREADY_RAN_TODAY", istDate: day, alertSent: false });
  }

  try {
    const scanner = deps.scanFn ?? runLiveSwingScan;
    const result = await scanner(now);
    // A token outage returns a reason and is not marked, so the 15:45 backup can still run the scan.
    // A verdict counts as done: a pick, a completed scan with no setup, or a market-regime no-trade.
    // Infrastructure gaps (token outage, NIFTY bar not yet available) are not marked, so the 15:45 backup retries them.
    const infrastructureGap = Boolean(result.reason) && !/^(NO_TRADE|No stocks met)/.test(result.reason ?? "");

    let alertSent = false;
    // The scan never writes to Saved Picks: a pick is saved only when the user clicks Save.
    if (result.status === "PICK" && result.pick) {
      const notify = deps.notifyFn ?? sendSwingPickAlert;
      const alertRes = await notify(result.pick).catch(() => ({ ok: false }));
      alertSent = Boolean(alertRes?.ok);
    } else if (result.status === "NO_SETUP") {
      const wrap = deps.wrapFn ?? sendDailyWrapHeartbeat;
      const dateIst = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
      }).format(now);
      const wrapRes = await wrap({ dateIst, swingStatus: "NO_SETUP" }).catch(() => ({ ok: false }));
      alertSent = Boolean(wrapRes?.ok);
    }

    // A pick counts as done only once it is delivered, so an undelivered pick is retried by the 15:45 backup.
    // A verdict counts as done: a no-trade or a completed scan with no setup. Infrastructure gaps are retried too.
    const verdictDone = result.status === "PICK" ? alertSent : !infrastructureGap;
    if (verdictDone) {
      await markers.markRun(day);
    }

    return Response.json({
      ok: true,
      ...result,
      alertSent,
      durationMs: Date.now() - start,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[CRON:SWING_SCAN_ERROR] ${message}`);
    return Response.json({ error: message }, { status: 500 });
  }
}
