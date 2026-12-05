export const dynamic = "force-dynamic";

// Controlled entrypoint for GitHub Actions and the Render loop. It can only collect and monitor paper evidence;
// it has no order-placement capability. The cycle itself lives in paperCycle.ts.
import { timingSafeEqual, createHash } from "node:crypto";
import { runPaperCycle } from "@/lib/services/paperCycle";

function equal(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export async function POST(request: Request) {
  const token = process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied || !equal(token, supplied)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const operator = process.env.OPERATOR_TOKEN;
  if (!operator || operator.length < 32) return Response.json({ error: "scheduler is not configured with an operator token" }, { status: 503 });

  const outcome = await runPaperCycle(new Date());
  switch (outcome.kind) {
    case "CONFLICT":
      return Response.json({ error: "paper cycle already running" }, { status: 409 });
    case "BLOCKED":
      // The cloud state could not be restored, so nothing was collected, opened or written.
      return Response.json({ id: outcome.id, error: "paper state not restored", reason: outcome.reason, stage: "restore" }, { status: 503 });
    case "CHECKPOINT_FAILED":
      // Evidence collection is not operationally useful on Render's ephemeral filesystem unless the cloud checkpoint
      // succeeds. Fail closed so GitHub cannot report a misleading green run while Supabase is unavailable.
      return Response.json(
        { id: outcome.id, error: "supabase checkpoint unavailable", persistenceIssue: outcome.persistenceIssue, stage: "checkpoint" },
        { status: 503 },
      );
    case "ERROR":
      return Response.json({ id: outcome.id, error: "paper cycle failed", stage: outcome.stage }, { status: 502 });
    case "SKIPPED_CLOSED_MARKET":
      // Intentional: no trading window and nothing open. Not a failure, so never a 5xx.
      return Response.json({ ok: true, skippedClosedMarket: true });
    case "DONE":
      return Response.json(outcome.body);
  }
}
