/** Default backoff schedule: 1 minute, 5 minutes, 30 minutes. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000, 1_800_000];

export type RetryDecision =
  | { exhausted: false; nextRetryAt: Date; delayMs: number }
  | { exhausted: true };

/** Computes whether another retry should be scheduled or the notification has permanently failed. */
export function nextRetryDecision(
  attempts: number,
  now: Date = new Date(),
  delaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): RetryDecision {
  const delayMs = delaysMs[attempts - 1];
  if (delayMs === undefined) {
    return { exhausted: true };
  }
  return {
    exhausted: false,
    delayMs,
    nextRetryAt: new Date(now.getTime() + delayMs),
  };
}
