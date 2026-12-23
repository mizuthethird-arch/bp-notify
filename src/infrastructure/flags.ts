import { z } from 'zod';

const FLAGS_TTL_MS = 30_000;
const TIMEOUT_MS = 5000;
const flagsSchema = z.object({ items: z.array(z.object({ key: z.string(), enabled: z.boolean() })) });

export interface FlagsOptions {
  opsUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
  now?: () => number;
}

/** Says whether a feature flag of bp-ops is on. It keeps the last answer when ops cannot be reached, and starts off. */
export function createFlags({ opsUrl, getServiceToken, now = Date.now }: FlagsOptions) {
  let enabled = new Set<string>();
  let readAt = -Infinity;

  async function read(): Promise<void> {
    const response = await fetch(`${opsUrl}/internal/feature-flags`, {
      headers: { authorization: `Bearer ${await getServiceToken('flags.read')}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return;
    const { items } = flagsSchema.parse(await response.json());
    enabled = new Set(items.filter((flag) => flag.enabled).map((flag) => flag.key));
  }

  return async (key: string): Promise<boolean> => {
    if (now() - readAt >= FLAGS_TTL_MS) {
      readAt = now();
      await read().catch(() => undefined);
    }
    return enabled.has(key);
  };
}

export type IsEnabled = ReturnType<typeof createFlags>;
