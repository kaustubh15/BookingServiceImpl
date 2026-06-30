import { randomUUID } from 'crypto';
import type { Charge, PaymentFailureConfig, PaymentProvider } from './types';
import { applyPostCommitFailure, applyPreCommitFailure } from './utils';

export class MockPaymentProvider implements PaymentProvider {
  private readonly charges = new Map<string, Charge>(); // idempotencyKey → Charge
  private readonly refundedChargeIds = new Set<string>();
  private readonly attempts = new Map<string, number>();

  constructor(private readonly failures: PaymentFailureConfig = {}) {}

  async charge(amountCents: number, currency: string, idempotencyKey: string): Promise<Charge> {
    const existing = this.charges.get(idempotencyKey);
    if (existing) return existing;

    const mode = this.failures.charge ?? { type: 'none' };
    await applyPreCommitFailure(mode, this.attempts, `charge:${idempotencyKey}`);

    const charge: Charge = {
      chargeId: randomUUID(),
      amountCents,
      currency,
      status: 'succeeded',
      idempotencyKey,
      createdAt: new Date().toISOString(),
    };

    // Store before applyPostCommitFailure so a retry with the same key finds it.
    this.charges.set(idempotencyKey, charge);

    applyPostCommitFailure(mode);
    return charge;
  }

  async refund(chargeId: string): Promise<void> {
    if (this.refundedChargeIds.has(chargeId)) return;

    const mode = this.failures.refund ?? { type: 'none' };
    await applyPreCommitFailure(mode, this.attempts, `refund:${chargeId}`);

    this.refundedChargeIds.add(chargeId);
    applyPostCommitFailure(mode);
  }
}
