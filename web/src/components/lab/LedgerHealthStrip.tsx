// Ledger health for /paper-trading: where paper state is kept, whether a restore is blocking new trades, and the breaker
// state of the account in view. Server component: it reads this process's live state.
import { supabaseEnabled, supabasePersistenceIssue } from "@/lib/services/supabasePersistence";
import { paperPersistenceBlockedReason } from "@/lib/services/paperValidationPersistence";
import { circuitBreaker, labCircuitBreakers } from "@/lib/services/portfolioCircuitBreaker";
import { isLabProfile } from "@/lib/lab/profiles";
import { breakerLine, persistenceLine, type HealthLine } from "@/lib/paperHealth";

const TONE: Record<HealthLine["tone"], string> = {
  ok: "border-emerald-800/60 bg-emerald-950/30 text-emerald-300",
  warn: "border-amber-700/60 bg-amber-950/30 text-amber-200",
  bad: "border-red-800/60 bg-red-950/30 text-red-300",
};

export function LedgerHealthStrip({ profile }: { profile: string }) {
  const persistence = persistenceLine({
    cloudConfigured: supabaseEnabled(),
    issue: supabasePersistenceIssue(),
    restoreBlock: paperPersistenceBlockedReason(),
  });
  const scoped = isLabProfile(profile) ? labCircuitBreakers[profile] : circuitBreaker;
  const scope = isLabProfile(profile) ? "Lab breaker" : "Exec-V1 breaker";
  const breaker = breakerLine(scoped.getState(), scope);
  const lines = [persistence, breaker];
  return (
    <ul aria-label="Ledger health" className="grid gap-2 md:grid-cols-2">
      {lines.map((line) => (
        <li key={line.text} className={`rounded-lg border px-3 py-2 text-xs ${TONE[line.tone]}`}>{line.text}</li>
      ))}
    </ul>
  );
}
