import { randomUUID } from 'crypto';
import { resolve } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Worker } from '@temporalio/worker';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { build } from '../src/server';
import { TimelineStore } from '../src/timeline/store';
import { createActivities, MAX_ATTEMPTS } from '../src/activities';
import { MockInventoryProvider } from '../src/providers/MockInventoryProvider';
import { MockPaymentProvider } from '../src/providers/MockPaymentProvider';
import type { BookingResult } from '../src/types';

// Each test that starts a workflow must use a unique ID: the Temporal test environment
// is shared across the suite, and REJECT_DUPLICATE makes completed workflows un-restartable.
function newBookingId() { return randomUUID(); }

describe('POST /bookings', () => {
  let env: TestWorkflowEnvironment;

  // createTimeSkipping uses an in-process test server (no binary download).
  // createLocal() starts the full Temporal dev server — use that for integration
  // tests against the real server; createTimeSkipping() is sufficient here.
  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createTimeSkipping();
  }, 30_000);

  afterAll(async () => {
    await env.teardown();
  });

  // Fresh in-memory store and server per test for full isolation.
  let app: FastifyInstance;
  let store: TimelineStore;

  beforeEach(async () => {
    store = new TimelineStore(':memory:');
    app = await build(store, env.client);
  });

  afterEach(async () => {
    await app.close();
    store.close();
  });

  // Helper: create a worker backed by the test environment and run it until
  // the supplied promise resolves. The worker shuts down cleanly afterwards.
  async function withWorker<T>(
    promise: Promise<T>,
    overrides: { inventory?: MockInventoryProvider; payment?: MockPaymentProvider } = {},
  ): Promise<T> {
    const inventory = overrides.inventory ?? new MockInventoryProvider();
    const payment   = overrides.payment   ?? new MockPaymentProvider();

    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: 'booking-service',
      workflowsPath: resolve(__dirname, '../src/workflows/bookingWorkflow.ts'),
      activities: createActivities(inventory, payment, store),
    });

    return worker.runUntil(promise);
  }

  // ── Happy path ──────────────────────────────────────────────────────────────

  it('confirms a booking and returns a typed result', async () => {
    const bookingId = newBookingId();

    const response = await withWorker(
      app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      }),
    );

    expect(response.statusCode).toBe(201);
    const body = response.json<BookingResult>();
    expect(body.bookingId).toBe(bookingId);
    expect(body.status).toBe('confirmed');
    expect(body.holdId).toBeTruthy();
    expect(body.chargeId).toBeTruthy();
  }, 30_000);

  it('writes the complete event sequence to the timeline', async () => {
    const bookingId = newBookingId();

    await withWorker(
      app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      }),
    );

    const events = store.queryByBookingId(bookingId);
    expect(events.map(e => e.type)).toEqual([
      'booking.created',
      'step.started',          // hold
      'provider.call.started',
      'provider.call.succeeded',
      'step.completed',
      'step.started',          // charge
      'provider.call.started',
      'provider.call.succeeded',
      'step.completed',
      'step.started',          // consume
      'provider.call.started',
      'provider.call.succeeded',
      'step.completed',
      'workflow.completed',
    ]);

    // Spot-check the hold provider call
    const holdSucceeded = events.find(e => e.step === 'hold' && e.type === 'provider.call.succeeded');
    expect(holdSucceeded?.provider).toBe('inventory');
    expect(holdSucceeded?.output).toMatchObject({ status: 'held', offerId: 'offer-1' });
    expect(holdSucceeded?.idempotencyKey).toBe(`${bookingId}-hold`);

    // Spot-check the charge provider call
    const chargeSucceeded = events.find(e => e.step === 'charge' && e.type === 'provider.call.succeeded');
    expect(chargeSucceeded?.provider).toBe('payment');
    expect(chargeSucceeded?.output).toMatchObject({ status: 'succeeded', amountCents: 5000 });
    expect(chargeSucceeded?.idempotencyKey).toBe(`${bookingId}-charge`);

    // Terminal event
    const terminal = events[events.length - 1];
    expect(terminal?.finalState).toBe('confirmed');
    expect(terminal?.resolution).toBe('Booking confirmed');
  }, 30_000);

  // ── Timeline endpoint integration ───────────────────────────────────────────

  it('GET /bookings/:id/timeline returns confirmed state after booking completes', async () => {
    const bookingId = newBookingId();

    await withWorker(
      app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      }),
    );

    const timeline = await app.inject({ method: 'GET', url: `/bookings/${bookingId}/timeline` });

    expect(timeline.statusCode).toBe(200);
    const body = timeline.json();
    expect(body.currentState).toBe('confirmed');
    expect(body.summary).toBe('Booking confirmed');
    expect(body.events).toHaveLength(14);
  }, 30_000);

  // ── Validation ──────────────────────────────────────────────────────────────

  it('returns 400 when Idempotency-Key header is missing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/bookings',
      payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'Idempotency-Key header is required' });
  });

  it('returns 400 when Idempotency-Key is not a valid UUID', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'idempotency-key': 'not-a-uuid' },
      payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'Idempotency-Key must be a valid UUID' });
  });

  it('returns 400 when body is invalid', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'idempotency-key': newBookingId() },
      payload: { offerId: 'offer-1' }, // missing amountCents and currency
    });
    expect(response.statusCode).toBe(400);
  });

  // ── Idempotency under concurrency ──────────────────────────────────────────

  describe('idempotency', () => {
    function inject(bookingId: string) {
      return app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      });
    }

    it('concurrent requests with the same key run one workflow and return identical results', async () => {
      const bookingId = newBookingId();

      // The createTimeSkipping environment fires a workflow execution timeout whenever
      // the event loop is briefly idle with a pending workflow but no active worker.
      // To prevent this: create the worker, start its polling loop, then spin on
      // setImmediate (a real Node.js timer, NOT a Temporal timer — not skipped) until
      // worker.state === 'RUNNING'. Only then fire the inject calls. The activity task
      // is dispatched to an already-polling worker with no idle window.
      const worker = await Worker.create({
        connection: env.nativeConnection,
        taskQueue: 'booking-service',
        workflowsPath: resolve(__dirname, '../src/workflows/bookingWorkflow.ts'),
        activities: createActivities(new MockInventoryProvider(), new MockPaymentProvider(), store),
      });

      const runPromise = worker.run();

      while (worker.state !== 'RUNNING') {
        await new Promise<void>(resolve => setImmediate(resolve));
      }

      let r1: Awaited<ReturnType<typeof inject>>;
      let r2: Awaited<ReturnType<typeof inject>>;
      try {
        [r1, r2] = await Promise.all([inject(bookingId), inject(bookingId)]);
      } finally {
        worker.shutdown();
        await runPromise.catch(() => {});
      }

      expect(r1!.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);

      // Both callers must receive the exact same booking result.
      const b1 = r1.json<BookingResult>();
      const b2 = r2.json<BookingResult>();
      expect(b1.bookingId).toBe(bookingId);
      expect(b1).toEqual(b2);

      // Exactly one booking.created — the losing request's start was rejected and
      // it joined the running workflow rather than writing a second event.
      const events = store.queryByBookingId(bookingId);
      expect(events.filter(e => e.type === 'booking.created')).toHaveLength(1);

      // Exactly one workflow.completed — the server guard prevents the second
      // concurrent response from writing a duplicate terminal event.
      expect(events.filter(e => e.type === 'workflow.completed')).toHaveLength(1);
    }, 30_000);

    it('sequential duplicate after success returns the same result without re-running the workflow', async () => {
      const bookingId = newBookingId();

      // First request — workflow executes.
      const first = await withWorker(inject(bookingId));
      expect(first.statusCode).toBe(201);
      const firstBody = first.json<BookingResult>();

      // Second request — no worker needed; handle.result() reads from Temporal history.
      const second = await app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      });
      expect(second.statusCode).toBe(201);
      expect(second.json<BookingResult>()).toEqual(firstBody);

      // Workflow ran once: exactly one booking.created and one workflow.completed.
      const events = store.queryByBookingId(bookingId);
      expect(events.filter(e => e.type === 'booking.created')).toHaveLength(1);
      expect(events.filter(e => e.type === 'workflow.completed')).toHaveLength(1);
    }, 30_000);

    it('sequential duplicate after failure returns the same 422 without writing extra events', async () => {
      const bookingId = newBookingId();
      const inventory = new MockInventoryProvider({ hold: { type: 'transient5xx', failCount: MAX_ATTEMPTS } });

      // First request — workflow fails.
      const first = await withWorker(inject(bookingId), { inventory });
      expect(first.statusCode).toBe(422);
      const eventCountAfterFirst = store.queryByBookingId(bookingId).length;

      // Second request — no worker needed; handle.result() re-throws the stored failure.
      const second = await app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      });
      expect(second.statusCode).toBe(422);

      // Guard prevents a second workflow.failed from being written.
      const events = store.queryByBookingId(bookingId);
      expect(events.filter(e => e.type === 'workflow.failed')).toHaveLength(1);
      expect(events).toHaveLength(eventCountAfterFirst);
    }, 30_000);
  });

  // ── Failure handling and compensation ───────────────────────────────────────

  describe('failure handling and compensation', () => {
    function inject(bookingId: string) {
      return app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': bookingId },
        payload: { offerId: 'offer-1', amountCents: 5000, currency: 'USD' },
      });
    }

    it('Q1: hold exhausts retries — 422, no compensation, finalState failed', async () => {
      const bookingId = newBookingId();
      const inventory = new MockInventoryProvider({ hold: { type: 'transient5xx', failCount: MAX_ATTEMPTS } });

      const response = await withWorker(inject(bookingId), { inventory });

      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: 'Booking failed', bookingId });

      const events = store.queryByBookingId(bookingId);
      const types = events.map(e => e.type);

      // 1 booking.created + 3×(step.started + provider.call.started + provider.call.failed)
      // + 2×retry.scheduled + 1×step.failed + 1×workflow.failed = 14
      expect(types).toHaveLength(14);
      expect(types.filter(t => t === 'retry.scheduled')).toHaveLength(2);  // after attempts 1 and 2
      expect(types).toContain('step.failed');
      expect(types).not.toContain('compensation.started');                  // nothing to compensate
      expect(events.filter(e => e.step === 'charge' || e.step === 'consume')).toHaveLength(0);

      const terminal = events[events.length - 1];
      expect(terminal.type).toBe('workflow.failed');
      expect(terminal.finalState).toBe('failed');

      // All non-terminal events belong to the hold step
      const holdEvents = events.filter(e => e.step === 'hold');
      expect(holdEvents).toHaveLength(12);
    }, 30_000);

    it('Q2: charge exhausts retries — 422, hold released, finalState compensated', async () => {
      const bookingId = newBookingId();
      const payment = new MockPaymentProvider({ charge: { type: 'transient5xx', failCount: MAX_ATTEMPTS } });

      const response = await withWorker(inject(bookingId), { payment });

      expect(response.statusCode).toBe(422);

      const events = store.queryByBookingId(bookingId);
      const types = events.map(e => e.type);

      // 1 booking.created
      // + 4 hold-success events (step.started, provider.call.started, .succeeded, step.completed)
      // + 3×(step.started + provider.call.started + provider.call.failed) + 2×retry.scheduled + step.failed
      // + compensation.started
      // + 4 release-success events
      // + compensation.completed + workflow.failed = 24
      expect(types).toHaveLength(24);
      expect(types).toContain('compensation.started');
      expect(types).toContain('compensation.completed');
      expect(types.filter(t => t === 'retry.scheduled')).toHaveLength(2); // charge retries

      const steps = events.map(e => e.step).filter(Boolean);
      expect(steps).not.toContain('consume');         // consume never reached
      expect(steps).not.toContain('refund');          // no charge to refund
      expect(steps).toContain('release');             // hold was released

      expect(events.find(e => e.step === 'release' && e.type === 'step.completed')).toBeTruthy();

      const terminal = events[events.length - 1];
      expect(terminal.type).toBe('workflow.failed');
      expect(terminal.finalState).toBe('compensated');
    }, 30_000);

    it('Q3: consume exhausts retries — 422, charge refunded and hold released', async () => {
      const bookingId = newBookingId();
      const inventory = new MockInventoryProvider({ consume: { type: 'transient5xx', failCount: MAX_ATTEMPTS } });

      const response = await withWorker(inject(bookingId), { inventory });

      expect(response.statusCode).toBe(422);

      const events = store.queryByBookingId(bookingId);
      const types = events.map(e => e.type);

      // 1 booking.created
      // + 4 hold-success + 4 charge-success
      // + 3×(step.started + provider.call.started + provider.call.failed) + 2×retry.scheduled + step.failed
      // + compensation.started + 4 refund-success + 4 release-success + compensation.completed + workflow.failed = 32
      expect(types).toHaveLength(32);
      expect(types).toContain('compensation.started');
      expect(types).toContain('compensation.completed');

      expect(events.find(e => e.step === 'refund'  && e.type === 'step.completed')).toBeTruthy();
      expect(events.find(e => e.step === 'release' && e.type === 'step.completed')).toBeTruthy();

      const terminal = events[events.length - 1];
      expect(terminal.type).toBe('workflow.failed');
      expect(terminal.finalState).toBe('compensated');
    }, 30_000);

    it('successLost on charge self-heals via idempotency — booking still confirmed', async () => {
      const bookingId = newBookingId();
      const payment = new MockPaymentProvider({ charge: { type: 'successLost' } });

      const response = await withWorker(inject(bookingId), { payment });

      expect(response.statusCode).toBe(201);
      expect(response.json<BookingResult>().status).toBe('confirmed');

      const events = store.queryByBookingId(bookingId);
      const types = events.map(e => e.type);

      // charge attempt 1 failed, attempt 2 returned committed charge
      expect(types).toHaveLength(18);
      expect(types).not.toContain('compensation.started');

      const chargeEvents = events.filter(e => e.step === 'charge');
      expect(chargeEvents.filter(e => e.type === 'provider.call.failed')).toHaveLength(1);
      expect(chargeEvents.filter(e => e.type === 'provider.call.succeeded')).toHaveLength(1);
      expect(chargeEvents.filter(e => e.type === 'retry.scheduled')).toHaveLength(1);

      // Only one unique idempotency key used — no double charge
      const chargeKeys = new Set(chargeEvents.map(e => e.idempotencyKey).filter(Boolean));
      expect(chargeKeys.size).toBe(1);

      const terminal = events[events.length - 1];
      expect(terminal.type).toBe('workflow.completed');
      expect(terminal.finalState).toBe('confirmed');
    }, 30_000);
  });
});
