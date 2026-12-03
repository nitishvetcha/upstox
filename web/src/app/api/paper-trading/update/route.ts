import { requireOperator } from "../../../../lib/operatorSession.ts";
import { logEvent } from "../../../../lib/ops/structuredLog.ts";
import { NextResponse } from "next/server";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { syncLinkedOpportunities } from "@/lib/services/paperOpportunitySync";
import { getSnapshot } from "@/lib/services/market";
import type { IndexId } from "@/lib/types";

export async function POST(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  try {
    const body = await request.json().catch(() => ({}));
    const index: IndexId = body.index === "banknifty" ? "banknifty" : "nifty";

    const snapshot = await getSnapshot(index);
    const engine = getPaperTradingEngine();
    const result = engine.evaluateOpenTrades(snapshot);
    syncLinkedOpportunities();

    if (!result.ok) {
      // The ledger write failed and the in-memory state was rolled back. The reason stays in the server log only.
      logEvent("error", "paper_trading_update_persist_failed", { index, error: result.error });
      return NextResponse.json(
        { status: "error", message: "paper ledger could not be saved; open trades were not changed" },
        { status: 500 },
      );
    }
    return NextResponse.json({
      status: "success",
      data: result.trades,
      count: result.trades.length,
      mode: "PAPER",
    });
  } catch (err) {
    return NextResponse.json({ status: "error", message: (err as Error).message }, { status: 400 });
  }
}
