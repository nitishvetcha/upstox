// Live wiring for the lab collector: real index candles, snapshots and the paper store. Runs only in Upstox mode
// during market hours; anything else returns no signals (fail closed).
import { getSnapshot, providerMode } from "../services/market.ts";
import { upstoxProvider } from "../services/upstoxMarket.ts";
import { resolveCredential } from "../services/upstoxAuth.ts";
import { listPaperOpportunities, savePaperOpportunity } from "../services/paperOpportunityStore.ts";
import { serverProvenance } from "../services/paperOpportunityProvenance.ts";
import { marketStatus } from "../time.ts";
import { collectLabOpportunities, type LabCollectResult } from "./collector.ts";

export async function runLabCollection(now: Date = new Date()): Promise<LabCollectResult> {
  if (providerMode() !== "upstox" || marketStatus(now) !== "OPEN") return { created: [], errors: [] };
  return collectLabOpportunities({
    now: () => now,
    candles5m: async (index) => {
      const credential = await resolveCredential();
      if (!credential) throw new Error("UPSTOX_NOT_CONNECTED");
      return (await upstoxProvider(credential.token, () => now).getCandles(index, "5m")).candles;
    },
    snapshot: (index) => getSnapshot(index),
    provenanceOk: (snapshot) =>
      serverProvenance({ ...snapshot.sources, breadth: { status: snapshot.breadth?.status ?? null, source: snapshot.sources.breadth } } as never).ok,
    existing: () => listPaperOpportunities(),
    save: (opportunity) => savePaperOpportunity(opportunity),
  });
}
