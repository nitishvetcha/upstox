import { PaperTradingEngine } from "../paperEngine.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { upstoxStreamClient } from "./upstoxStreamClient.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { loadPaperLedger, savePaperLedger } from "./paperLedgerStore.ts";
import { setBreakerLedger } from "./portfolioCircuitBreaker.ts";

// Process-wide singleton, kept on globalThis so every route bundle shares one engine (and one in-memory ledger).
// State is durable: loaded from .data/paper-trades on first use and saved on every change, so a restart resumes
// open positions with identical P&L and cannot re-open them (the duplicate guard sees them).
const g = globalThis as unknown as { __upstoxPaperEngine?: PaperTradingEngine };

export function getPaperTradingEngine(): PaperTradingEngine {
  if (!g.__upstoxPaperEngine) {
    const ledger = loadPaperLedger();
    if (ledger.error) logEvent("error", "paper_ledger_load_failed", { reason: ledger.error });
    else if (ledger.recoveredFromBackup) logEvent("warn", "paper_ledger_recovered_from_backup", {});
    if (ledger.quarantinedEvents > 0) logEvent("warn", "paper_ledger_torn_events_quarantined", { events: ledger.quarantinedEvents });
    // allowMock: false: a MOCK snapshot can never open a trade in the real ledger.
    const engine = new PaperTradingEngine(undefined, {
      allowMock: false,
      blocked: ledger.error,
      // Entry gate reads the live WebSocket book of each leg (feed currentTs). Option keys join the live subscription.
      depthSource: {
        subscribe: (keys) => upstoxStreamClient.subscribeInstruments(keys),
        get: (key) => {
          const q = quoteManager.getQuote(key);
          return q ? { bid: q.bid, ask: q.ask, depthFeedTs: q.depthFeedTs } : null;
        },
      },
      onChange: (trades, events) => {
        try { savePaperLedger(trades, events); }
        catch (e) { logEvent("error", "paper_ledger_save_failed", { message: (e as Error).message }); throw e; }
      },
    });
    engine.setTrades(ledger.trades, ledger.events);
    g.__upstoxPaperEngine = engine;
    setBreakerLedger(() => engine.getTrades());
  }
  return g.__upstoxPaperEngine;
}
