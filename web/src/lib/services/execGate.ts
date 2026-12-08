// What the Exec-V1 entry gate would do right now, for the /readiness status strip. Read-only: it reports the same rules
// riskService applies (EXTREME event risk blocks new entries; otherwise an open exchange session allows them).
import type { NewsSentiment } from "../types.ts";
import { commodityMarketStatus, marketStatus } from "../time.ts";
import { RISK_ORDER, type RiskLevel } from "./newsConfig.ts";

export interface ExecGate {
  entries: "ACTIVE" | "PAUSED" | "IDLE";
  eventRisk: RiskLevel | "UNKNOWN";
  line: string;
}

// `news` is one entry per index; null when news could not be loaded at all.
export function execGateStatus(now: Date, news: readonly NewsSentiment[] | null): ExecGate {
  const eventRisk: RiskLevel | "UNKNOWN" = news === null
    ? "UNKNOWN"
    : news.reduce<RiskLevel>((worst, n) => (RISK_ORDER.indexOf(n.eventRisk.level) > RISK_ORDER.indexOf(worst) ? n.eventRisk.level : worst), "NONE");
  const extreme = news?.find((n) => n.eventRisk.level === "EXTREME");
  if (extreme) {
    const reason = extreme.eventRisk.reason ?? "reason not recorded";
    return { entries: "PAUSED", eventRisk, line: `Exec-V1 entries: PAUSED (EXTREME event risk: ${reason}) · Event risk: EXTREME` };
  }
  // Name every exchange that is open now: equity runs 09:15–15:30 and MCX runs into the evening, so both can be open at once.
  const sessions = [marketStatus(now) === "OPEN" ? "EQUITY" : null, commodityMarketStatus(now) === "OPEN" ? "MCX" : null].filter((s): s is string => s !== null);
  if (sessions.length === 0) return { entries: "IDLE", eventRisk, line: `Exec-V1 entries: IDLE (no exchange session open) · Event risk: ${eventRisk}` };
  return { entries: "ACTIVE", eventRisk, line: `Exec-V1 entries: ACTIVE (${sessions.join(" + ")}) · Event risk: ${eventRisk}` };
}
