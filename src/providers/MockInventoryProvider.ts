import { randomUUID } from 'crypto';
import type { Hold, InventoryFailureConfig, InventoryProvider } from './types';
import { applyPostCommitFailure, applyPreCommitFailure } from './utils';

const HOLD_TTL_MS = 15 * 60 * 1000; // 15 minutes

export class MockInventoryProvider implements InventoryProvider {
  private readonly holds = new Map<string, Hold>();    // idempotencyKey → Hold
  private readonly holdById = new Map<string, Hold>(); // holdId → Hold
  private readonly attempts = new Map<string, number>();

  constructor(private readonly failures: InventoryFailureConfig = {}) {}

  async hold(offerId: string, idempotencyKey: string): Promise<Hold> {
    const existing = this.holds.get(idempotencyKey);
    if (existing) return existing;

    const mode = this.failures.hold ?? { type: 'none' };
    await applyPreCommitFailure(mode, this.attempts, `hold:${idempotencyKey}`);

    const now = new Date();
    const hold: Hold = {
      holdId: randomUUID(),
      offerId,
      status: 'held',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + HOLD_TTL_MS).toISOString(),
    };

    // Store before applyPostCommitFailure so a retry with the same key finds it.
    this.holds.set(idempotencyKey, hold);
    this.holdById.set(hold.holdId, hold);

    applyPostCommitFailure(mode);
    return hold;
  }

  async release(holdId: string): Promise<void> {
    const hold = this.holdById.get(holdId);
    if (!hold || hold.status === 'released') return;

    const mode = this.failures.release ?? { type: 'none' };
    await applyPreCommitFailure(mode, this.attempts, `release:${holdId}`);

    hold.status = 'released';
    applyPostCommitFailure(mode);
  }

  async consume(holdId: string): Promise<void> {
    const hold = this.holdById.get(holdId);
    if (!hold || hold.status === 'consumed') return;

    const mode = this.failures.consume ?? { type: 'none' };
    await applyPreCommitFailure(mode, this.attempts, `consume:${holdId}`);

    hold.status = 'consumed';
    applyPostCommitFailure(mode);
  }
}
