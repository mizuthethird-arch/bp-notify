import { startRabbit, type RabbitHandle } from '@barpraza/testing';
import { vi } from 'vitest';

/** Starts a RabbitMQ for one test file, because files that share a broker receive each other's events on notify.events. */
export async function startOwnRabbit(): Promise<RabbitHandle> {
  vi.stubEnv('BP_TEST_RABBIT_URL', undefined);
  try {
    return await startRabbit();
  } finally {
    vi.unstubAllEnvs();
  }
}
