import { afterEach, describe, expect, it } from 'vitest';
import { FastifyInstance } from 'fastify';
import { build } from '../src/server';

describe('GET /health', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  it('returns 200 with status ok', async () => {
    app = await build();

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});