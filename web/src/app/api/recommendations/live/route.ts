export const dynamic = "force-dynamic";

import { requireOperator } from "@/lib/operatorSession";
import { filterCandidates, PROVISIONAL_PRIME_NOTE, toGraded } from "@/lib/recommendations/candidates";
import { loadLiveCandidates } from "@/lib/recommendations/liveCandidates";
import type { FillGrade } from "@/lib/recommendations/grade";

// Read-only SELECT on paper_opportunities. Rows without entry telemetry grade Rejected (MISSING_TELEMETRY).
export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const url = new URL(request.url);
  const fill = url.searchParams.get("fillGrade");
  const fillGrade = fill === "Prime" || fill === "Standard" || fill === "Rejected" ? (fill as FillGrade) : undefined;
  const perfect = url.searchParams.get("perfect") === "1";
  const candidates = filterCandidates(loadLiveCandidates(new Date()).map(toGraded), { fillGrade, perfect });
  return Response.json({ source: "paper_opportunities", generatedAt: new Date().toISOString(), provisional: PROVISIONAL_PRIME_NOTE, candidates });
}
