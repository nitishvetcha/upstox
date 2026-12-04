import { requireOperator } from "../../../../lib/operatorSession.ts";
import { getPaperTradingEngine } from "../../../../lib/services/paperStore.ts";
import { matchesProfileFilter, parseProfileFilter } from "../../../../lib/lab/present.ts";

export async function GET(req: Request) {
  const refused = requireOperator(req);
  if (refused) return refused;
  const filter = parseProfileFilter(new URL(req.url).searchParams.get("profile") ?? undefined);
  const engine = getPaperTradingEngine();
  const trades = engine.getTrades().filter((t) => matchesProfileFilter(t, filter));
  return Response.json({ status: "success", profile: filter, data: trades, mode: "PAPER" });
}
