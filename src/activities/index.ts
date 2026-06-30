import { Context } from '@temporalio/activity';
import type { Hold, Charge, InventoryProvider, PaymentProvider } from '../providers/types';
import { ProviderError } from '../providers/types';
import type { TimelineStore } from '../timeline/store';
import type { TimelineEventInput, WorkflowStep } from '../timeline/types';
import { MAX_ATTEMPTS } from '../config';

export { MAX_ATTEMPTS } from '../config';

export type HoldInventoryInput    = { bookingId: string; offerId: string };
export type ChargePaymentInput    = { bookingId: string; amountCents: number; currency: string };
export type ConsumeInventoryInput = { bookingId: string; holdId: string };
export type ReleaseInventoryInput = { bookingId: string; holdId: string };
export type RefundPaymentInput    = { bookingId: string; chargeId: string };
export type RecordEventInput      = Pick<TimelineEventInput, 'bookingId' | 'type' | 'resolution' | 'error'>;

export function createActivities(
  inventory: InventoryProvider,
  payment: PaymentProvider,
  store: TimelineStore,
) {
  function ts() { return new Date().toISOString(); }

  // Writes provider.call.* and retry.scheduled / step.failed events around a provider call.
  // Returns the provider result on success; on failure writes the failure events and re-throws.
  async function withProviderCall<T>(
    base: { bookingId: string; step: WorkflowStep; provider: 'inventory' | 'payment'; operation: string; idempotencyKey: string; attempt: number; input: Record<string, unknown> },
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    store.insert({ ...base, timestamp: ts(), type: 'provider.call.started' });
    try {
      const result = await fn();
      const output = (result !== undefined && result !== null)
        ? { ...(result as object) }
        : undefined;
      store.insert({ ...base, timestamp: ts(), type: 'provider.call.succeeded', output, durationMs: Date.now() - startedAt });
      return result;
    } catch (err) {
      const code = err instanceof ProviderError ? err.code : 'UNKNOWN';
      const msg  = err instanceof Error ? err.message : 'Unknown error';
      const errorDetail = { type: code, message: msg };
      store.insert({ ...base, timestamp: ts(), type: 'provider.call.failed', durationMs: Date.now() - startedAt, error: errorDetail });
      if (base.attempt < MAX_ATTEMPTS) {
        store.insert({ ...base, timestamp: ts(), type: 'retry.scheduled', retryReason: msg });
      } else {
        store.insert({ ...base, timestamp: ts(), type: 'step.failed', error: errorDetail });
      }
      throw err;
    }
  }

  return {
    // ── Main booking steps ────────────────────────────────────────────────────

    async holdInventory(input: HoldInventoryInput): Promise<Hold> {
      const { bookingId, offerId } = input;
      const { attempt } = Context.current().info;
      const idempotencyKey = `${bookingId}-hold`;
      const startedAt = Date.now();

      store.insert({ bookingId, timestamp: ts(), type: 'step.started', step: 'hold', attempt });
      const hold = await withProviderCall(
        { bookingId, step: 'hold', provider: 'inventory', operation: 'hold', idempotencyKey, attempt, input: { offerId, idempotencyKey } },
        () => inventory.hold(offerId, idempotencyKey),
      );
      store.insert({ bookingId, timestamp: ts(), type: 'step.completed', step: 'hold', attempt, durationMs: Date.now() - startedAt });
      return hold;
    },

    async chargePayment(input: ChargePaymentInput): Promise<Charge> {
      const { bookingId, amountCents, currency } = input;
      const { attempt } = Context.current().info;
      const idempotencyKey = `${bookingId}-charge`;
      const startedAt = Date.now();

      store.insert({ bookingId, timestamp: ts(), type: 'step.started', step: 'charge', attempt });
      const charge = await withProviderCall(
        { bookingId, step: 'charge', provider: 'payment', operation: 'charge', idempotencyKey, attempt, input: { amountCents, currency, idempotencyKey } },
        () => payment.charge(amountCents, currency, idempotencyKey),
      );
      store.insert({ bookingId, timestamp: ts(), type: 'step.completed', step: 'charge', attempt, durationMs: Date.now() - startedAt });
      return charge;
    },

    async consumeInventory(input: ConsumeInventoryInput): Promise<void> {
      const { bookingId, holdId } = input;
      const { attempt } = Context.current().info;
      const startedAt = Date.now();

      store.insert({ bookingId, timestamp: ts(), type: 'step.started', step: 'consume', attempt });
      await withProviderCall(
        { bookingId, step: 'consume', provider: 'inventory', operation: 'consume', idempotencyKey: holdId, attempt, input: { holdId } },
        () => inventory.consume(holdId),
      );
      store.insert({ bookingId, timestamp: ts(), type: 'step.completed', step: 'consume', attempt, durationMs: Date.now() - startedAt });
    },

    // ── Compensation steps ────────────────────────────────────────────────────

    async releaseInventory(input: ReleaseInventoryInput): Promise<void> {
      const { bookingId, holdId } = input;
      const { attempt } = Context.current().info;
      const startedAt = Date.now();

      store.insert({ bookingId, timestamp: ts(), type: 'step.started', step: 'release', attempt });
      await withProviderCall(
        { bookingId, step: 'release', provider: 'inventory', operation: 'release', idempotencyKey: holdId, attempt, input: { holdId } },
        () => inventory.release(holdId),
      );
      store.insert({ bookingId, timestamp: ts(), type: 'step.completed', step: 'release', attempt, durationMs: Date.now() - startedAt });
    },

    async refundPayment(input: RefundPaymentInput): Promise<void> {
      const { bookingId, chargeId } = input;
      const { attempt } = Context.current().info;
      const startedAt = Date.now();

      store.insert({ bookingId, timestamp: ts(), type: 'step.started', step: 'refund', attempt });
      await withProviderCall(
        { bookingId, step: 'refund', provider: 'payment', operation: 'refund', idempotencyKey: chargeId, attempt, input: { chargeId } },
        () => payment.refund(chargeId),
      );
      store.insert({ bookingId, timestamp: ts(), type: 'step.completed', step: 'refund', attempt, durationMs: Date.now() - startedAt });
    },

    // ── Workflow event bridge ─────────────────────────────────────────────────
    // The workflow sandbox cannot write to SQLite directly; this activity bridges that gap.

    async recordTimelineEvent(input: RecordEventInput): Promise<void> {
      store.insert({
        bookingId:  input.bookingId,
        timestamp:  ts(),
        type:       input.type,
        resolution: input.resolution,
        error:      input.error,
      });
    },
  };
}

export type BookingActivities = ReturnType<typeof createActivities>;
