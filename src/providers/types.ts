export type Hold = {
  holdId: string;
  offerId: string;
  status: 'held' | 'released' | 'consumed';
  expiresAt: string;
  createdAt: string; // extended: provider-side commit timestamp, used in timeline
};

export type Charge = {
  chargeId: string;
  amountCents: number;
  currency: string;
  status: 'succeeded' | 'failed' | 'pending';
  idempotencyKey: string;
  createdAt: string; // extended: provider-side commit timestamp, used in timeline
};

export type FailureMode =
  | { type: 'none' }
  | { type: 'transient5xx'; failCount: number } // fail N times, then succeed
  | { type: 'timeout'; delayMs: number }        // delay past activity timeout, then throw
  | { type: 'successLost' };                    // commit side effect, then throw

export type InventoryFailureConfig = {
  hold?: FailureMode;
  release?: FailureMode;
  consume?: FailureMode;
};

export type PaymentFailureConfig = {
  charge?: FailureMode;
  refund?: FailureMode;
};

export class ProviderError extends Error {
  constructor(
    public readonly code: 'SERVICE_UNAVAILABLE' | 'TIMEOUT' | 'CONNECTION_RESET',
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface InventoryProvider {
  hold(offerId: string, idempotencyKey: string): Promise<Hold>;
  release(holdId: string): Promise<void>;
  consume(holdId: string): Promise<void>;
}

export interface PaymentProvider {
  charge(amountCents: number, currency: string, idempotencyKey: string): Promise<Charge>;
  refund(chargeId: string): Promise<void>;
}
