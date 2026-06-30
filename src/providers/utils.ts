import { FailureMode, ProviderError } from './types';

// Throws before any side effect is committed (transient5xx, timeout).
export async function applyPreCommitFailure(
  mode: FailureMode,
  attempts: Map<string, number>,
  attemptKey: string,
): Promise<void> {
  if (mode.type === 'transient5xx') {
    const count = (attempts.get(attemptKey) ?? 0) + 1;
    attempts.set(attemptKey, count);
    if (count <= mode.failCount) {
      throw new ProviderError(
        'SERVICE_UNAVAILABLE',
        `Transient error (attempt ${count} of ${mode.failCount})`,
      );
    }
  }

  if (mode.type === 'timeout') {
    await new Promise<void>(resolve => setTimeout(resolve, mode.delayMs));
    throw new ProviderError('TIMEOUT', 'Request timed out');
  }
}

// Throws after the side effect is committed (successLost).
// The caller must call this AFTER writing to its idempotency store.
export function applyPostCommitFailure(mode: FailureMode): void {
  if (mode.type === 'successLost') {
    throw new ProviderError('CONNECTION_RESET', 'Response lost — side effect was committed');
  }
}
