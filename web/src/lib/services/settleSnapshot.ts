// Resolves a snapshot load to null on failure, so one failed quote degrades its section instead of the whole response.
// The failure is logged with its label, so a missing section can be traced in logs.
export async function settleSnapshot<T>(load: () => Promise<T>, label = "snapshot"): Promise<T | null> {
  try {
    return await load();
  } catch (err) {
    console.warn(JSON.stringify({
      evt: "snapshot_unavailable",
      label,
      reason: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}
