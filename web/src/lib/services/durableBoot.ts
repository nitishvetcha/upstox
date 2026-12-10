// Boot-time restore of durable state after an ephemeral redeploy. Runs once per process, in the background.
// Each restore is fail-closed: an unreadable durable copy changes nothing locally.
import { hydrateTrackedPicks } from "./trackedPicksStore.ts";
import { restoreSettlementEvidence } from "./paperValidationPersistence.ts";
import { tokenStatus } from "./upstoxAuth.ts";
import { hydrateAlertKeys } from "./notificationService.ts";
import { hydrateHeartbeatMarkers } from "./dailyHeartbeat.ts";
import { hydrateLabScanSnapshot } from "../lab/scanSnapshot.ts";
import { restorePinFromDurable } from "../operatorPinDurable.ts";
import { supabaseEnabled } from "./supabasePersistence.ts";
import { logEvent } from "../ops/structuredLog.ts";

export async function hydrateDurableStateAtBoot(): Promise<{ trackedPicksAdded: number; settlementFilesRestored: number; tokenStatus: string | null; alertKeysAdded: number; heartbeatMarkersAdded: number; operatorPinRestored: boolean; labScanRestored: boolean }> {
  // Without DATABASE_URL, the token, ledger and picks live only on the ephemeral disk and are lost on redeploy.
  if (process.env.NODE_ENV === "production" && !supabaseEnabled()) {
    logEvent("error", "durable_state_disabled", { reason: "DATABASE_URL is not set: token, paper ledger and picks will not survive a redeploy" });
  }
  const [tracked, settlement, token, alerts, heartbeats, pin, labScan] = await Promise.allSettled([
    hydrateTrackedPicks(),
    restoreSettlementEvidence(),
    tokenStatus(),
    hydrateAlertKeys(),
    hydrateHeartbeatMarkers(),
    restorePinFromDurable(),
    hydrateLabScanSnapshot(),
  ]);
  const count = (r: PromiseSettledResult<number>) => (r.status === "fulfilled" ? r.value : 0);
  return {
    trackedPicksAdded: count(tracked),
    settlementFilesRestored: count(settlement),
    tokenStatus: token.status === "fulfilled" ? token.value.status : null,
    alertKeysAdded: count(alerts),
    heartbeatMarkersAdded: count(heartbeats),
    operatorPinRestored: pin.status === "fulfilled" && pin.value === true,
    labScanRestored: labScan.status === "fulfilled" && labScan.value === true,
  };
}
