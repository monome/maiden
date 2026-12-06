import { beforeAll, describe, expect, it } from 'vitest';
import { assertServerReachable } from './helpers.js';
import { json, request } from './client.js';

describe('root and api info', () => {
  beforeAll(async () => {
    await assertServerReachable();
  });

  it('GET / redirects to /maiden/', async () => {
    const { response, status } = await request('/', { redirect: 'manual' });
    expect(status).toBe(302);
    const location = response.headers.get('location');
    // Trailing slash so relative assets (repl-endpoints.json) resolve under /maiden/.
    expect(location).toMatch(/\/maiden\/?$/);
    expect(location.endsWith('/')).toBe(true);
  });

  it('GET /api/v1 returns api name and version', async () => {
    const { status, body } = await json('/api/v1');
    expect(status).toBe(200);
    expect(body).toEqual(
      expect.objectContaining({
        api: 'maiden',
        version: expect.any(String),
      }),
    );
    expect(body.version.length).toBeGreaterThan(0);
  });

  it('GET /api/v1/device returns storage stats', async () => {
    const { status, body } = await json('/api/v1/device');
    expect(status).toBe(200);
    expect(typeof body.bytes_available).toBe('number');
    expect(typeof body.bytes_total).toBe('number');
    expect(body.bytes_available).toBeGreaterThanOrEqual(0);
    expect(body.bytes_total).toBeGreaterThanOrEqual(0);
    expect(body.bytes_available).toBeLessThanOrEqual(body.bytes_total);
  });
});
