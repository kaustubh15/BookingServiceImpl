import Fastify, { FastifyInstance } from 'fastify';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { Client } from '@temporalio/client';
import { getTemporalClient } from './client';
import { TimelineStore } from './timeline/store';
import type { TimelineResponse } from './timeline/types';
import type { BookingRequest, BookingResult } from './types';
import type { bookingWorkflow } from './workflows/bookingWorkflow';

// import type erases to nothing at runtime — the workflow module (which calls
// proxyActivities at module level) is never executed outside the worker sandbox.

const TASK_QUEUE = 'booking-service';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function build(
  store = new TimelineStore(':memory:'),
  temporalClient?: Client,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });

  app.get('/health', async () => ({ status: 'ok' }));

  // ── POST /bookings ──────────────────────────────────────────────────────────
  app.post<{ Body: BookingRequest }>('/bookings', {
    schema: {
      body: {
        type: 'object',
        required: ['offerId', 'amountCents', 'currency'],
        properties: {
          offerId:      { type: 'string' },
          amountCents:  { type: 'integer', minimum: 1 },
          currency:     { type: 'string', minLength: 3, maxLength: 3 },
        },
      },
    },
  }, async (request, reply) => {
    const key = request.headers['idempotency-key'];
    if (!key || typeof key !== 'string') {
      return reply.status(400).send({ error: 'Idempotency-Key header is required' });
    }
    if (!UUID_RE.test(key)) {
      return reply.status(400).send({ error: 'Idempotency-Key must be a valid UUID' });
    }

    const bookingId = key;
    const { offerId, amountCents, currency } = request.body;
    const client = temporalClient ?? await getTemporalClient();

    let handle;
    try {
      handle = await client.workflow.start<typeof bookingWorkflow>('bookingWorkflow', {
        taskQueue: TASK_QUEUE,
        workflowId: bookingId,
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        args: [{ bookingId, offerId, amountCents, currency }],
      });

      // Only written for new workflow starts — concurrent/repeated requests skip this
      // so there is exactly one booking.created event per booking.
      store.insert({
        bookingId,
        timestamp: new Date().toISOString(),
        type: 'booking.created',
        input: { offerId, amountCents, currency },
      });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) {
        handle = client.workflow.getHandle(bookingId);
      } else {
        throw err;
      }
    }

    let result: BookingResult;
    try {
      result = await handle.result() as BookingResult;
    } catch (err) {
      // Multiple concurrent requests share one workflow and all await handle.result().
      // Node.js is single-threaded and better-sqlite3 is synchronous, so this
      // check-then-write is race-free: only the first caller writes the terminal event.
      const events = store.queryByBookingId(bookingId);
      if (!events.some(e => e.type === 'workflow.failed')) {
        const compensated = events.some(e => e.type === 'compensation.completed');
        store.insert({
          bookingId,
          timestamp: new Date().toISOString(),
          type: 'workflow.failed',
          finalState: compensated ? 'compensated' : 'failed',
          resolution: compensated ? 'Booking failed — compensation completed' : 'Booking failed',
          error: {
            type: 'WorkflowFailure',
            message: err instanceof Error ? err.message : 'Unknown error',
          },
        });
      }
      return reply.status(422).send({ error: 'Booking failed', bookingId });
    }

    // Same race-free guard for the success path.
    if (!store.queryByBookingId(bookingId).some(e => e.type === 'workflow.completed')) {
      store.insert({
        bookingId,
        timestamp: new Date().toISOString(),
        type: 'workflow.completed',
        finalState: 'confirmed',
        resolution: 'Booking confirmed',
      });
    }

    return reply.status(201).send(result);
  });

  // ── GET /bookings/:id/timeline ──────────────────────────────────────────────
  app.get<{ Params: { id: string } }>('/bookings/:id/timeline', async (request, reply) => {
    const { id } = request.params;
    const events = store.queryByBookingId(id);

    if (events.length === 0) {
      return reply.status(404).send({ error: 'Booking not found' });
    }

    const currentState = events.reduce<TimelineResponse['currentState']>(
      (acc, event) => event.finalState ?? acc,
      'in_progress',
    );

    const lastResolution = events.slice().reverse().find(e => e.resolution)?.resolution;
    const summary = lastResolution ?? 'Booking in progress';

    return { bookingId: id, currentState, summary, events } satisfies TimelineResponse;
  });

  return app;
}

if (require.main === module) {
  const store = new TimelineStore('./booking.db');
  build(store)
    .then(app => app.listen({ port: 3000, host: '0.0.0.0' }))
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}
