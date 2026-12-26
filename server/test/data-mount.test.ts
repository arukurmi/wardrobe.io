import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openDb, type Db } from '../src/db.js';
import { createApp } from '../src/app.js';

/**
 * The `/data` static mount accumulated four independent protections from four
 * separate security branches — the opt-in bearer gate, the traversal guard,
 * nosniff on served files, and the global security headers — and then the mount
 * itself was relocated out of `server.ts` into `createApp`. Each protection was
 * covered only in isolation (mocked req/res, or the middleware alone), so a
 * merge that dropped one from the mount's argument list would not have failed a
 * single test.
 *
 * These assertions go through the real app so the wiring itself is covered.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let dataDir: string;

beforeEach(() => {
  db = openDb(':memory:');
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wardrobe-datamount-'));
  fs.mkdirSync(path.join(dataDir, 'pieces'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'pieces', 'V1StGXR8_Z5j.webp'), 'fake-image-bytes');
  // Written to dataDir's PARENT so that serving it would be a genuine escape.
  fs.writeFileSync(path.join(dataDir, '..', 'wardrobe-escape-secret.txt'), 'top secret');
  app = createApp(db, dataDir);
});

afterEach(() => {
  delete process.env.WARDROBE_TOKEN;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(path.join(dataDir, '..', 'wardrobe-escape-secret.txt'), { force: true });
});

describe('the /data mount is wired with every guard', () => {
  it('serves a real file from the mount', async () => {
    const res = await request(app).get('/data/pieces/V1StGXR8_Z5j.webp');
    expect(res.status).toBe(200);
    // supertest buffers an image content-type into res.body, not res.text.
    expect(res.body.toString()).toBe('fake-image-bytes');
  });

  it('carries nosniff on the served file', async () => {
    const res = await request(app).get('/data/pieces/V1StGXR8_Z5j.webp');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('carries the global security headers on the served file', async () => {
    const res = await request(app).get('/data/pieces/V1StGXR8_Z5j.webp');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toBeDefined();
  });

  // blockTraversal's live contribution is the encoded-SLASH case. An encoded
  // dot-segment (%2e%2e) never reaches the mount at all — Express 5's router
  // resolves it during matching and 404s before dispatching to /data — so the
  // guard exists for the forms the router does pass through.
  it('400s an encoded-slash traversal via blockTraversal', async () => {
    const res = await request(app).get('/data/pieces/..%2f..%2fwardrobe-escape-secret.txt');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'bad path' });
  });

  it('never serves content from above the mount root', async () => {
    for (const p of [
      '/data/pieces/..%2f..%2fwardrobe-escape-secret.txt',
      '/data/pieces/%2e%2e/%2e%2e/wardrobe-escape-secret.txt',
      '/data/%2e%2e/wardrobe-escape-secret.txt',
    ]) {
      const res = await request(app).get(p);
      expect(res.status).not.toBe(200);
      expect(String(res.text ?? '')).not.toContain('top secret');
    }
  });

  it('400s a null byte in the path', async () => {
    const res = await request(app).get('/data/pieces/ok%00.webp');
    expect(res.status).toBe(400);
  });
});

describe('the /data mount honours the opt-in bearer gate', () => {
  it('is open when WARDROBE_TOKEN is unset', async () => {
    const res = await request(app).get('/data/pieces/V1StGXR8_Z5j.webp');
    expect(res.status).toBe(200);
  });

  it('401s an unauthenticated image request when the token is set', async () => {
    process.env.WARDROBE_TOKEN = 'hunter2';
    const gated = createApp(openDb(':memory:'), dataDir);
    const res = await request(gated).get('/data/pieces/V1StGXR8_Z5j.webp');
    expect(res.status).toBe(401);
  });

  it('serves the image with the right bearer token', async () => {
    process.env.WARDROBE_TOKEN = 'hunter2';
    const gated = createApp(openDb(':memory:'), dataDir);
    const res = await request(gated)
      .get('/data/pieces/V1StGXR8_Z5j.webp')
      .set('Authorization', 'Bearer hunter2');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('fake-image-bytes');
  });
});
