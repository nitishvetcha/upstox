export const dynamic = "force-dynamic";

// Scheduler-only entrypoint for the Monthly #1 Mutual Fund Pick. Idempotent per IST month (mf-monthly-YYYY-MM).
import { timingSafeEqual, createHash } from "node:crypto";
import { sendTelegramMessage } from "@/lib/services/notificationService";
import { runMonthlyPick } from "@/lib/mutualFunds/monthlyPick";
import { navCutoffStatus } from "@/lib/mutualFunds/nav";
import { loadWatchlist } from "@/lib/mutualFunds/reports";

function equal(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export async function POST(request: Request) {
  const token = process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied || !equal(token, supplied)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const now = new Date();
  const result = await runMonthlyPick(now, {
    loadFunds: async () => (await loadWatchlist()).map((c) => c.fund),
    send: (text) => sendTelegramMessage(text),
  });
  // The NAV date a purchase placed at this moment would get, so the scheduler log shows the 15:00 IST cut-off outcome.
  return Response.json({ ...result, navCutoff: navCutoffStatus(now) });
}
