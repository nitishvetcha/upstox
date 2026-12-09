// Plain-language health lines for the paper ledger: where its state is kept, whether new trades are allowed, and the
// gross-to-net money breakdown. Pure, so the server pages and the client readiness page show the same wording.

export type HealthTone = "ok" | "warn" | "bad";
export interface HealthLine {
  tone: HealthTone;
  text: string;
}

export interface PersistenceInputs {
  cloudConfigured: boolean; // DATABASE_URL is set
  issue: string | null; // last cloud write or connection problem, from supabasePersistenceIssue()
  restoreBlock: string | null; // why new trades are refused, from paperPersistenceBlockedReason()
}

export function persistenceLine(p: PersistenceInputs): HealthLine {
  if (!p.cloudConfigured) {
    return { tone: "bad", text: "Ephemeral disk warning: DATABASE_URL is not set, so the paper ledger is lost on a redeploy." };
  }
  if (p.restoreBlock) return { tone: "bad", text: p.restoreBlock };
  if (p.issue) return { tone: "bad", text: `Cloud checkpoint problem: ${p.issue.replace(/_/g, " ").toLowerCase()}. Trades are kept locally until it clears.` };
  return { tone: "ok", text: "Cloud persistence on: DATABASE_URL is set and no checkpoint error is recorded." };
}

export interface BreakerInputs {
  status: string; // NORMAL, HEAT_STOP, DAILY_HALT, POSITION_CAP or CORRELATED_LIMIT
  isTradeAllowed: boolean;
  activeReasons: string[];
}

export function breakerLine(b: BreakerInputs, scope: string): HealthLine {
  if (b.isTradeAllowed && b.status === "NORMAL") {
    return { tone: "ok", text: `${scope}: circuit breaker normal, new trades allowed.` };
  }
  const why = b.activeReasons.length > 0 ? b.activeReasons.join(" · ") : b.status.replace(/_/g, " ").toLowerCase();
  return { tone: "warn", text: `${scope}: new trades paused (${b.status.replace(/_/g, " ").toLowerCase()}): ${why}.` };
}

const money = (n: number) => `${n < 0 ? "−" : ""}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;

// Realized gross, charges and net, reconciled as gross − charges = net. Open-trade mark is net of round-trip costs too.
export function grossToNetText(s: { grossPnL: number; totalCosts: number; netPnL: number }): string {
  return `Gross ${money(s.grossPnL)} − charges ${money(s.totalCosts)} = net ${money(s.netPnL)}`;
}
