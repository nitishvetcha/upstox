import { timingSafeEqual, createHash } from "node:crypto";
import { runLiveSwingScan, type SwingScanResult } from "../../../../lib/stockV2/swingLiveScanner.ts";
import { sendSwingPickAlert, sendDailyWrapHeartbeat } from "../../../../lib/services/notificationService.ts";
import { defaultSavedPicksFile, loadPicks, savePick, type SaveResult } from "../../../../lib/savedPicks.ts";
import { pickFromSwingPick } from "../../../../lib/savedPickMapping.ts";
import { checkpointSavedPicks, restoreSavedPicksIfMissing } from "../../../../lib/services/savedPicksPersistence.ts";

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
  savePickFn?: (input: ReturnType<typeof pickFromSwingPick>, now: Date) => SaveResult;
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

  try {
    const scanner = deps.scanFn ?? runLiveSwingScan;
    const result = await scanner(now);

    let alertSent = false;
    let savedPick: { id: string; savedAt: string; alreadySaved: boolean } | null = null;
    if (result.status === "PICK" && result.pick) {
      if (!deps.savePickFn) await restoreSavedPicksIfMissing(defaultSavedPicksFile());
      const saveFn =
        deps.savePickFn ??
        ((input, at) => savePick(defaultSavedPicksFile(), input, at));
      try {
        const saved = saveFn(pickFromSwingPick(result.pick), now);
        if (saved.ok) {
          savedPick = { id: saved.pick.id, savedAt: saved.pick.savedAt, alreadySaved: false };
          if (!deps.savePickFn) {
            await checkpointSavedPicks(loadPicks(defaultSavedPicksFile()));
          }
        } else if ("duplicate" in saved && saved.duplicate) {
          savedPick = { id: saved.existing.id, savedAt: saved.existing.savedAt, alreadySaved: true };
        }
      } catch {
        // Non-fatal: do not block swing scan alert delivery if saved-picks file write fails
      }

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
      const wrapRes = await wrap({
        dateIst,
        swingStatus: "NO_SETUP",
        paperOptionsCount: 0,
        runnerStatus: "Bot Healthy",
      }).catch(() => ({ ok: false }));
      alertSent = Boolean(wrapRes?.ok);
    }

    return Response.json({
      ok: true,
      ...result,
      savedPick,
      alertSent,
      durationMs: Date.now() - start,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[CRON:SWING_SCAN_ERROR] ${message}`);
    return Response.json({ error: message }, { status: 500 });
  }
}
