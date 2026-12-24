// Injection point for the opening route's server-side snapshot. Production uses the real market service.
// Only tests replace it, through setOpenSnapshotProviderForTests, which production code never calls.
import { getSnapshotForExpiry } from "./market.ts";
import type { Snapshot, UnderlyingId } from "../types.ts";

export const openDeps: { getSnapshot: (index: UnderlyingId, expiry?: string | null) => Promise<Snapshot>; now: () => Date } = {
  getSnapshot: (index, expiry) => getSnapshotForExpiry(index, expiry),
  now: () => new Date(),
};

export function setOpenSnapshotProviderForTests(fn: ((index: UnderlyingId) => Promise<Snapshot>) | null, clock?: () => Date): void {
  openDeps.getSnapshot = fn ?? ((index, expiry) => getSnapshotForExpiry(index, expiry));
  openDeps.now = clock ?? (() => new Date());
}
