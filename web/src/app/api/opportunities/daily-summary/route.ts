export const dynamic = "force-dynamic";

import { listPaperOpportunities, isFixture, buildDailySummary } from "@/lib/services/paperOpportunityStore";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { profileOf } from "@/lib/lab/profiles";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const date = searchParams.get("date") ?? new Date().toISOString().slice(0, 10);
  const all = listPaperOpportunities().filter((o) => !isFixture(o) && profileOf(o) === "exec-v1");
  const summary = buildDailySummary(all, date, getPaperTradingEngine().getTrades().filter((t) => profileOf(t) === "exec-v1"));
  return Response.json(summary);
}
