// Live wiring for the manual exit reminder: reads the open real-money journal entries and any still-open
// Exec-V1 / Option Runner paper position, then hands them to the pure reminder.
//
// Paper positions are included because the operator mirrors those alerts by hand: an Exec-V1 or Runner trade
// still open at 15:05 means a real contract is probably still open in Upstox too. They carry an expiry, so they
// also tell the reminder whether today is an expiry day even when the journal entry did not record one.
import { istToday } from "../time.ts";
import { listPaperOpportunities } from "./paperOpportunityStore.ts";
import { readManualTrades } from "./manualTradeLog.ts";
import { REAL_MONEY_INDEXES } from "../recommendations/actionVerdict.ts";
import {
  defaultManualExitReminderDeps, runManualExitReminder, type OpenManualPosition,
} from "./manualExitReminder.ts";

/** Open journal entries plus open paper positions on a real-money index, deduped per underlying + contract. */
export function openRealMoneyPositions(now = new Date()): OpenManualPosition[] {
  const out: OpenManualPosition[] = [];
  const seen = new Set<string>();
  const push = (p: OpenManualPosition) => {
    const key = `${p.underlying}|${p.contract}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };

  for (const t of readManualTrades()) {
    if (t.closedAt !== null) continue;
    push({ underlying: t.underlying, lane: t.lane, contract: t.contract, lots: t.lots, expiry: t.expiry ?? null });
  }

  // A paper position only counts when it is on an index the operator trades with real money.
  for (const o of listPaperOpportunities()) {
    if (o.status !== "OPEN") continue;
    if (!REAL_MONEY_INDEXES.includes(o.underlying)) continue;
    const contract = o.strike != null && o.optionType ? `${o.strike} ${o.optionType}` : o.underlying;
    push({
      underlying: o.underlying,
      lane: o.strategyProfile ?? "EXEC_V1",
      contract,
      lots: null,
      expiry: o.expiry ? istToday(new Date(o.expiry.length === 10 ? `${o.expiry}T00:00:00Z` : o.expiry)) : null,
    });
  }
  return out;
}

/** Called from the 20s bot tick. Returns what happened, for logs. */
export async function runManualExitReminderLive(now = new Date()) {
  return runManualExitReminder(now, { ...defaultManualExitReminderDeps(), positions: () => openRealMoneyPositions(now) });
}
