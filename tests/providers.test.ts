import { describe, expect, it } from 'vitest';
import { MockInventoryProvider } from '../src/providers/MockInventoryProvider';
import { MockPaymentProvider } from '../src/providers/MockPaymentProvider';

// ─── InventoryProvider ────────────────────────────────────────────────────────

describe('MockInventoryProvider', () => {
  describe('hold', () => {
    it('returns a valid Hold on success', async () => {
      const provider = new MockInventoryProvider();
      const hold = await provider.hold('offer-1', 'key-1');

      expect(hold.holdId).toBeTruthy();
      expect(hold.offerId).toBe('offer-1');
      expect(hold.status).toBe('held');
      expect(new Date(hold.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(hold.createdAt).toBeTruthy();
    });

    it('is idempotent — same key returns the exact same Hold', async () => {
      const provider = new MockInventoryProvider();
      const first = await provider.hold('offer-1', 'key-1');
      const second = await provider.hold('offer-1', 'key-1');

      expect(second).toBe(first); // same object reference
    });

    it('different keys produce independent Holds', async () => {
      const provider = new MockInventoryProvider();
      const a = await provider.hold('offer-1', 'key-a');
      const b = await provider.hold('offer-1', 'key-b');

      expect(a.holdId).not.toBe(b.holdId);
    });

    it('transient5xx — fails failCount times then succeeds', async () => {
      const provider = new MockInventoryProvider({ hold: { type: 'transient5xx', failCount: 2 } });

      await expect(provider.hold('offer-1', 'key-1')).rejects.toThrow('Transient error (attempt 1 of 2)');
      await expect(provider.hold('offer-1', 'key-1')).rejects.toThrow('Transient error (attempt 2 of 2)');
      const hold = await provider.hold('offer-1', 'key-1');
      expect(hold.status).toBe('held');
    });

    it('transient5xx — independent counters per key', async () => {
      const provider = new MockInventoryProvider({ hold: { type: 'transient5xx', failCount: 1 } });

      await expect(provider.hold('offer-1', 'key-a')).rejects.toThrow();
      // key-b has its own counter, starts at 0
      await expect(provider.hold('offer-1', 'key-b')).rejects.toThrow();

      // both succeed on their second attempt
      const a = await provider.hold('offer-1', 'key-a');
      const b = await provider.hold('offer-1', 'key-b');
      expect(a.status).toBe('held');
      expect(b.status).toBe('held');
    });

    it('timeout — throws TIMEOUT after delayMs', async () => {
      const provider = new MockInventoryProvider({ hold: { type: 'timeout', delayMs: 20 } });

      await expect(provider.hold('offer-1', 'key-1')).rejects.toMatchObject({
        code: 'TIMEOUT',
      });
    }, 1000);

    it('successLost — commits Hold then throws; retry returns committed Hold', async () => {
      const provider = new MockInventoryProvider({ hold: { type: 'successLost' } });

      // First call: side effect committed, response lost
      await expect(provider.hold('offer-1', 'key-1')).rejects.toMatchObject({
        code: 'CONNECTION_RESET',
      });

      // Retry with same key: finds the committed Hold, no failure applied
      const hold = await provider.hold('offer-1', 'key-1');
      expect(hold.status).toBe('held');
      expect(hold.offerId).toBe('offer-1');
    });
  });

  describe('release', () => {
    it('changes hold status to released', async () => {
      const provider = new MockInventoryProvider();
      const hold = await provider.hold('offer-1', 'key-1');

      await provider.release(hold.holdId);
      expect(hold.status).toBe('released');
    });

    it('is idempotent — releasing twice does not throw', async () => {
      const provider = new MockInventoryProvider();
      const hold = await provider.hold('offer-1', 'key-1');

      await provider.release(hold.holdId);
      await expect(provider.release(hold.holdId)).resolves.toBeUndefined();
      expect(hold.status).toBe('released');
    });

    it('no-ops on unknown holdId', async () => {
      const provider = new MockInventoryProvider();
      await expect(provider.release('nonexistent')).resolves.toBeUndefined();
    });
  });

  describe('consume', () => {
    it('changes hold status to consumed', async () => {
      const provider = new MockInventoryProvider();
      const hold = await provider.hold('offer-1', 'key-1');

      await provider.consume(hold.holdId);
      expect(hold.status).toBe('consumed');
    });

    it('is idempotent — consuming twice does not throw', async () => {
      const provider = new MockInventoryProvider();
      const hold = await provider.hold('offer-1', 'key-1');

      await provider.consume(hold.holdId);
      await expect(provider.consume(hold.holdId)).resolves.toBeUndefined();
      expect(hold.status).toBe('consumed');
    });
  });
});

// ─── PaymentProvider ──────────────────────────────────────────────────────────

describe('MockPaymentProvider', () => {
  describe('charge', () => {
    it('returns a valid Charge on success', async () => {
      const provider = new MockPaymentProvider();
      const charge = await provider.charge(5000, 'USD', 'key-1');

      expect(charge.chargeId).toBeTruthy();
      expect(charge.amountCents).toBe(5000);
      expect(charge.currency).toBe('USD');
      expect(charge.status).toBe('succeeded');
      expect(charge.idempotencyKey).toBe('key-1');
      expect(charge.createdAt).toBeTruthy();
    });

    it('is idempotent — same key returns the exact same Charge', async () => {
      const provider = new MockPaymentProvider();
      const first = await provider.charge(5000, 'USD', 'key-1');
      const second = await provider.charge(5000, 'USD', 'key-1');

      expect(second).toBe(first);
    });

    it('transient5xx — fails failCount times then succeeds', async () => {
      const provider = new MockPaymentProvider({ charge: { type: 'transient5xx', failCount: 1 } });

      await expect(provider.charge(5000, 'USD', 'key-1')).rejects.toThrow('Transient error (attempt 1 of 1)');
      const charge = await provider.charge(5000, 'USD', 'key-1');
      expect(charge.status).toBe('succeeded');
    });

    it('timeout — throws TIMEOUT after delayMs', async () => {
      const provider = new MockPaymentProvider({ charge: { type: 'timeout', delayMs: 20 } });

      await expect(provider.charge(5000, 'USD', 'key-1')).rejects.toMatchObject({
        code: 'TIMEOUT',
      });
    }, 1000);

    it('successLost — commits Charge then throws; retry returns committed Charge', async () => {
      const provider = new MockPaymentProvider({ charge: { type: 'successLost' } });

      await expect(provider.charge(5000, 'USD', 'key-1')).rejects.toMatchObject({
        code: 'CONNECTION_RESET',
      });

      const charge = await provider.charge(5000, 'USD', 'key-1');
      expect(charge.status).toBe('succeeded');
      expect(charge.amountCents).toBe(5000);
    });
  });

  describe('refund', () => {
    it('resolves without error', async () => {
      const provider = new MockPaymentProvider();
      const charge = await provider.charge(5000, 'USD', 'key-1');

      await expect(provider.refund(charge.chargeId)).resolves.toBeUndefined();
    });

    it('is idempotent — refunding twice does not throw', async () => {
      const provider = new MockPaymentProvider();
      const charge = await provider.charge(5000, 'USD', 'key-1');

      await provider.refund(charge.chargeId);
      await expect(provider.refund(charge.chargeId)).resolves.toBeUndefined();
    });
  });
});
