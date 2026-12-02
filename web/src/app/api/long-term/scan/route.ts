export const dynamic = "force-dynamic";

// Starts one weekly scan in the background. The scheduler (x-scheduler-token) runs it once per IST week; an operator
// may refresh it on demand. A second request while a scan runs gets 409, never a parallel scan.
import { timingSafeEqual, createHash } from "node:crypto";
import { requireOperator } from "@/lib/operatorSession";
import { isScanRunning, latestSnapshot, maybeSendDigest, refreshScan, weeklyScanDue, weekKeyOf } from "@/lib/services/longTermScanner";
import { productionSend, productionStore, scanDepsFor } from "@/lib/services/longTermProduction";

function schedulerAuthorized(request: Request): boolean {
  const token = process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied) return false;
  const h = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(token), h(supplied));
}

export async function POST(request: Request) {
  const scheduled = schedulerAuthorized(request);
  if (!scheduled) {
    const refused = requireOperator(request);
    if (refused) return refused;
  }
  if (isScanRunning()) return Response.json({ status: "ALREADY_RUNNING" }, { status: 409 });

  const now = new Date();
  const { available, snapshot } = await latestSnapshot(productionStore);
  if (!available) return Response.json({ status: "UNAVAILABLE", error: "long-term store unavailable" }, { status: 503 });
  if (scheduled && !weeklyScanDue(snapshot, weekKeyOf(now))) return Response.json({ status: "SKIPPED_ALREADY_THIS_WEEK" });

  const deps = await scanDepsFor(25_000);
  if (!deps) return Response.json({ status: "UPSTOX_NOT_CONNECTED", error: "connect Upstox first" }, { status: 503 });

  const trigger = scheduled ? "SCHEDULED" : "MANUAL";
  void refreshScan(deps, productionStore, trigger)
    .then((snap) => (scheduled ? maybeSendDigest(snap, productionStore, productionSend) : false))
    .catch((err) => console.error(JSON.stringify({ event: "long_term_scan_failed", message: err instanceof Error ? err.message : String(err) })));
  return Response.json({ status: "STARTED", trigger }, { status: 202 });
}
