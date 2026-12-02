// Boot-time restore of durable state after an ephemeral redeploy. Runs once per process, in the background.
// Each restore is fail-closed: an unreadable durable copy changes nothing locally.
import { hydrateTrackedPicks } from "./trackedPicksStore.ts";
import { restoreSettlementEvidence } from "./paperValidationPersistence.ts";
import { tokenStatus } from "./upstoxAuth.ts";
import { hydrateAlertKeys } from "./notificationService.ts";
import { hydrateHeartbeatMarkers } from "./dailyHeartbeat.ts";

export async function hydrateDurableStateAtBoot(): Promise<{ trackedPicksAdded: number; settlementFilesRestored: number; tokenStatus: string | null; alertKeysAdded: number; heartbeatMarkersAdded: number }> {
  const [tracked, settlement, token, alerts, heartbeats] = await Promise.allSettled([
    hydrateTrackedPicks(),
    restoreSettlementEvidence(),
    tokenStatus(),
    hydrateAlertKeys(),
    hydrateHeartbeatMarkers(),
  ]);
  const count = (r: PromiseSettledResult<number>) => (r.status === "fulfilled" ? r.value : 0);
  return {
    trackedPicksAdded: count(tracked),
    settlementFilesRestored: count(settlement),
    tokenStatus: token.status === "fulfilled" ? token.value.status : null,
    alertKeysAdded: count(alerts),
    heartbeatMarkersAdded: count(heartbeats),
  };
}
