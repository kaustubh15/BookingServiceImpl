import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../src/server';
import { TimelineStore } from '../src/timeline/store';
import type { TimelineEventInput } from '../src/timeline/types';

// Minimal event fixture so tests stay focused on what they're asserting.
function makeEvent(bookingId: string, overrides: Partial<TimelineEventInput> = {}): TimelineEventInput {
  return {
    bookingId,
    timestamp: new Date().toISOString(),
    type: 'booking.created',
    ...overrides,
  };
}

// ─── TimelineStore ────────────────────────────────────────────────────────────

describe('TimelineStore', () => {
  let store: TimelineStore;

  afterEach(() => store.close());

  it('inserts and retrieves an event', () => {
    store = new TimelineStore(':memory:');
    store.insert(makeEvent('booking-1'));

    const events = store.queryByBookingId('booking-1');
    expect(events).toHaveLength(1);
    expect(events[0].bookingId).toBe('booking-1');
    expect(events[0].type).toBe('booking.created');
    expect(events[0].eventId).toBeTruthy(); // assigned by the store
  });

  it('returns events in ascending timestamp order', () => {
    store = new TimelineStore(':memory:');

    store.insert(makeEvent('booking-1', { timestamp: '2024-01-01T00:00:02Z', type: 'step.started' }));
    store.insert(makeEvent('booking-1', { timestamp: '2024-01-01T00:00:01Z', type: 'booking.created' }));
    store.insert(makeEvent('booking-1', { timestamp: '2024-01-01T00:00:03Z', type: 'workflow.completed' }));

    const events = store.queryByBookingId('booking-1');
    expect(events.map(e => e.type)).toEqual(['booking.created', 'step.started', 'workflow.completed']);
  });

  it('scopes results to the requested bookingId', () => {
    store = new TimelineStore(':memory:');
    store.insert(makeEvent('booking-A'));
    store.insert(makeEvent('booking-B'));

    expect(store.queryByBookingId('booking-A')).toHaveLength(1);
    expect(store.queryByBookingId('booking-B')).toHaveLength(1);
    expect(store.queryByBookingId('booking-C')).toHaveLength(0);
  });

  it('round-trips optional JSON fields', () => {
    store = new TimelineStore(':memory:');
    store.insert(
      makeEvent('booking-1', {
        type: 'provider.call.succeeded',
        step: 'charge',
        provider: 'payment',
        operation: 'charge',
        input: { amountCents: 5000, currency: 'USD' },
        output: { chargeId: 'ch-123', status: 'succeeded' },
        idempotencyKey: 'key-abc',
        attempt: 2,
        durationMs: 142,
      }),
    );

    const [event] = store.queryByBookingId('booking-1');
    expect(event.input).toEqual({ amountCents: 5000, currency: 'USD' });
    expect(event.output).toEqual({ chargeId: 'ch-123', status: 'succeeded' });
    expect(event.idempotencyKey).toBe('key-abc');
    expect(event.attempt).toBe(2);
    expect(event.durationMs).toBe(142);
  });

  it('stores and retrieves finalState and resolution', () => {
    store = new TimelineStore(':memory:');
    store.insert(
      makeEvent('booking-1', {
        type: 'workflow.completed',
        finalState: 'confirmed',
        resolution: 'Booking confirmed after 1 payment retry',
      }),
    );

    const [event] = store.queryByBookingId('booking-1');
    expect(event.finalState).toBe('confirmed');
    expect(event.resolution).toBe('Booking confirmed after 1 payment retry');
  });
});

// ─── GET /bookings/:id/timeline ───────────────────────────────────────────────

describe('GET /bookings/:id/timeline', () => {
  let app: FastifyInstance;
  let store: TimelineStore;

  afterEach(async () => {
    await app.close();
    store.close();
  });

  it('returns 404 when no events exist for the booking', async () => {
    store = new TimelineStore(':memory:');
    app = await build(store);

    const response = await app.inject({ method: 'GET', url: '/bookings/nonexistent/timeline' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'Booking not found' });
  });

  it('returns events with currentState in_progress when no terminal event exists', async () => {
    store = new TimelineStore(':memory:');
    app = await build(store);

    store.insert(makeEvent('booking-1', { type: 'booking.created' }));
    store.insert(makeEvent('booking-1', { type: 'step.started', step: 'hold' }));

    const response = await app.inject({ method: 'GET', url: '/bookings/booking-1/timeline' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TimelineResponse;
    expect(body.bookingId).toBe('booking-1');
    expect(body.currentState).toBe('in_progress');
    expect(body.events).toHaveLength(2);
    expect(body.summary).toBe('Booking in progress');
  });

  it('returns confirmed state when workflow.completed is present', async () => {
    store = new TimelineStore(':memory:');
    app = await build(store);

    store.insert(makeEvent('booking-1', { type: 'booking.created' }));
    store.insert(
      makeEvent('booking-1', {
        type: 'workflow.completed',
        finalState: 'confirmed',
        resolution: 'Booking confirmed',
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/bookings/booking-1/timeline' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TimelineResponse;
    expect(body.currentState).toBe('confirmed');
    expect(body.summary).toBe('Booking confirmed');
  });

  it('returns compensated state when workflow failed after compensation', async () => {
    store = new TimelineStore(':memory:');
    app = await build(store);

    store.insert(makeEvent('booking-1', { type: 'booking.created' }));
    store.insert(makeEvent('booking-1', { type: 'compensation.started' }));
    store.insert(
      makeEvent('booking-1', {
        type: 'workflow.failed',
        finalState: 'compensated',
        resolution: 'Charge refunded and hold released after consume failure',
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/bookings/booking-1/timeline' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TimelineResponse;
    expect(body.currentState).toBe('compensated');
    expect(body.events).toHaveLength(3);
  });
});
