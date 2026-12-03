// Resolves a snapshot load to null on failure, so one failed quote degrades its section instead of the whole response.
export async function settleSnapshot<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch {
    return null;
  }
}
