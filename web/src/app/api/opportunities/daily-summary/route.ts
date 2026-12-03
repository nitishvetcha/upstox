export const dynamic = "force-dynamic";

import { listPaperOpportunities, isFixture, buildDailySummary } from "@/lib/services/paperOpportunityStore";
import { getPaperTradingEngine } from "@/lib/services/paperStore";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const date = searchParams.get("date") ?? new Date().toISOString().slice(0, 10);
  const all = listPaperOpportunities().filter((o) => !isFixture(o));
  const summary = buildDailySummary(all, date, getPaperTradingEngine().getTrades());
  return Response.json(summary);
}
