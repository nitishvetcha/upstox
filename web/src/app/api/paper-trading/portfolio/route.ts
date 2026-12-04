import { requireOperator } from "../../../../lib/operatorSession.ts";
import { getPaperTradingEngine } from "../../../../lib/services/paperStore.ts";
import { buildPaperLedgerReport, reconcileLedger } from "../../../../lib/paperReport.ts";
import { matchesProfileFilter, parseProfileFilter } from "../../../../lib/lab/present.ts";

export const dynamic = "force-dynamic";

// `data` is the portfolio summary (unchanged contract, scoped to `profile` which defaults to exec-v1).
// `report` and `reconciliation` come from the same ledger slice so dashboard, API, and report agree.
export async function GET(req: Request) {
  const refused = requireOperator(req);
  if (refused) return refused;
  const filter = parseProfileFilter(new URL(req.url).searchParams.get("profile") ?? undefined);
  const engine = getPaperTradingEngine();
  const summary = engine.getPortfolioSummary(filter);
  const trades = engine.getTrades().filter((t) => matchesProfileFilter(t, filter));
  const tradeIds = new Set(trades.map((t) => t.id));
  const events = engine.getEvents().filter((e) => tradeIds.has(e.tradeId));
  return Response.json({
    status: "success",
    profile: filter,
    data: summary,
    report: buildPaperLedgerReport(trades),
    reconciliation: reconcileLedger(trades, events),
    persistError: engine.lastPersistError,
    mode: "PAPER",
  });
}
