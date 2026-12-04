export const dynamic = "force-dynamic";

// Scheduler-only entrypoint for the daily Telegram heartbeat. Idempotent per slot and IST date.
import { timingSafeEqual, createHash } from "node:crypto";
import { runDailyHeartbeat, type ReadinessLine, type OpenSwingLine } from "../../../../lib/services/dailyHeartbeat.ts";
import { sendTelegramMessage } from "../../../../lib/services/notificationService.ts";
import { listPaperOpportunities } from "../../../../lib/services/paperOpportunityStore.ts";
import { currentPaperReadiness } from "../../../../lib/services/strategyReadiness.ts";
import { execV1Records } from "../../../../lib/lab/comparison.ts";
import { getPaperTradingEngine } from "../../../../lib/services/paperStore.ts";
import { SWING_PAPER_STRATEGY_KEY } from "../../../../lib/services/swingPaperEodRunner.ts";
import { tokenStatus } from "../../../../lib/services/upstoxAuth.ts";

function equal(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export async function POST(request: Request) {
  const token = process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied || !equal(token, supplied)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const now = new Date();
  const result = await runDailyHeartbeat(now, {
    tokenStatus: async () => (await tokenStatus(now)).status,
    readiness: async (): Promise<ReadinessLine[]> => {
      const exec = execV1Records(listPaperOpportunities(), getPaperTradingEngine().getTrades());
      return currentPaperReadiness(exec.opportunities, exec.trades).strategies.map((r) => ({
        strategy: r.strategy,
        completedTrades: r.completedTrades,
        wins: r.wins,
        losses: r.losses,
        netR: r.netR,
        profitFactor: r.profitFactor,
        verdict: r.verdict,
      }));
    },
    openSwing: async (): Promise<OpenSwingLine[]> =>
      getPaperTradingEngine()
        .getTrades()
        .filter((t) => t.status === "OPEN" && (t.instrumentType === "STOCK" || t.strategy === SWING_PAPER_STRATEGY_KEY))
        .map((t) => ({
          symbol: String(t.index),
          entry: t.entryPrice,
          stop: t.stopLoss,
          target: t.target1,
          status: t.status,
        })),
    send: (text) => sendTelegramMessage(text),
    appBaseUrl: process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL,
  });
  return Response.json(result);
}
