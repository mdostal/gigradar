/**
 * Runs `task` over `items`, at most `limit` at a time. Results keep the
 * items' order. After the first failure no further item is started, so a
 * rate limit or an expired deadline is not hammered; an item that was never
 * started has no result.
 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<(PromiseSettledResult<R> | undefined)[]> {
  const results: (PromiseSettledResult<R> | undefined)[] = items.map(() => undefined);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await task(items[index]!) };
      } catch (reason) {
        failed = true;
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The first failure in a mapLimited() result, if any. */
export function firstFailure(results: readonly (PromiseSettledResult<unknown> | undefined)[]): PromiseRejectedResult | undefined {
  return results.find((result): result is PromiseRejectedResult => result?.status === "rejected");
}
