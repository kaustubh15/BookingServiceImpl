import { proxyActivities } from '@temporalio/workflow';
import type { BookingActivities } from '../activities';
import type { Hold, Charge } from '../providers/types';
import type { BookingResult } from '../types';
import { MAX_ATTEMPTS } from '../config';

// proxyActivities is called at module level as Temporal recommends for performance.
// This file is only ever executed inside Temporal's workflow sandbox (bundled by the worker),
// never imported directly by server.ts — server.ts uses `import type` + a string name.
const {
  holdInventory,
  chargePayment,
  consumeInventory,
  releaseInventory,
  refundPayment,
  recordTimelineEvent,
} = proxyActivities<BookingActivities>({
  startToCloseTimeout: '30s',
  retry: {
    initialInterval: '1s',
    backoffCoefficient: 2,
    maximumAttempts: MAX_ATTEMPTS,
  },
});

export type WorkflowParams = {
  bookingId: string;
  offerId: string;
  amountCents: number;
  currency: string;
};

export async function bookingWorkflow(params: WorkflowParams): Promise<BookingResult> {
  const { bookingId, offerId, amountCents, currency } = params;

  let hold: Hold | null = null;
  let charge: Charge | null = null;

  try {
    hold   = await holdInventory({ bookingId, offerId });
    charge = await chargePayment({ bookingId, amountCents, currency });
    await consumeInventory({ bookingId, holdId: hold.holdId });

    return {
      bookingId,
      status: 'confirmed',
      holdId:   hold.holdId,
      chargeId: charge.chargeId,
    };
  } catch (err) {
    // Determine what succeeded so we know what to undo.
    const doRefund  = charge !== null;
    const doRelease = hold !== null;

    if (doRefund || doRelease) {
      const reason = doRefund
        ? 'Consume failed — refunding charge and releasing hold'
        : 'Charge failed — releasing hold';

      await recordTimelineEvent({ bookingId, type: 'compensation.started', resolution: reason });

      if (doRefund)  await refundPayment({ bookingId, chargeId: charge!.chargeId });
      if (doRelease) await releaseInventory({ bookingId, holdId: hold!.holdId });

      await recordTimelineEvent({ bookingId, type: 'compensation.completed' });
    }

    // Re-throw so the workflow fails; server.ts catches this via handle.result().
    throw err;
  }
}
