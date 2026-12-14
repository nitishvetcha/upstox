// Resolves with the work's result, or with the fallback once ms elapse, so a slow provider call cannot hold a page
// render. The work itself is not cancelled; a rejection from the work still propagates.
export async function boundedAwait<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
