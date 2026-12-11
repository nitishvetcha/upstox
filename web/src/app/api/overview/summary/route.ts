export const dynamic = "force-dynamic";

import { requireOperator } from "@/lib/operatorSession";
import { loadOverviewSummary } from "@/lib/overview/loadSummary";

// Read-only operator summary. No writes, no broker calls.
export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  return Response.json(await loadOverviewSummary(new Date()));
}
