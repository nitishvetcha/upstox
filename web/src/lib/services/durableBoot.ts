// Boot-time restore of durable state after an ephemeral redeploy. Runs once per process, in the background.
// Each restore is fail-closed: an unreadable durable copy changes nothing locally.
import { hydrateTrackedPicks } from "./trackedPicksStore.ts";
import { restoreSettlementEvidence } from "./paperValidationPersistence.ts";
import { tokenStatus } from "./upstoxAuth.ts";

export async function hydrateDurableStateAtBoot(): Promise<{ trackedPicksAdded: number; settlementFilesRestored: number; tokenStatus: string | null }> {
  const [tracked, settlement, token] = await Promise.allSettled([
    hydrateTrackedPicks(),
    restoreSettlementEvidence(),
    tokenStatus(),
  ]);
  return {
    trackedPicksAdded: tracked.status === "fulfilled" ? tracked.value : 0,
    settlementFilesRestored: settlement.status === "fulfilled" ? settlement.value : 0,
    tokenStatus: token.status === "fulfilled" ? token.value.status : null,
  };
}
