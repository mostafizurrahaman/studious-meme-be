import express, { type ErrorRequestHandler } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../config', () => ({
  default: {
    monitor: { username: 'mon', password: 'p:ss' },
    portpos: {},
  },
}));
vi.mock('../utils', () => ({
  AppError: class extends Error {
    constructor(
      public statusCode: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

import { monitorAuth } from './monitorAuth';
import { authLimiter, duplicateSubmissionGuard } from './rateLimit';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.get('/monitor', monitorAuth, (_req, res) => void res.send('stats'));
  app
    .route('/signin')
    .post(authLimiter, (req, res) =>
      void res.sendStatus(req.body.password === 'right' ? 200 : 401),
    );
  app
    .route('/forgot-password')
    .post(authLimiter, (_req, res) => void res.sendStatus(200));
  app.post('/order', duplicateSubmissionGuard(5000), (req, res) =>
    void setTimeout(() => res.sendStatus(req.body.fail ? 400 : 201), 20),
  );
  const onError: ErrorRequestHandler = (err, _req, res, _next) =>
    void res.sendStatus(err.statusCode ?? 500);
  app.use(onError);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => void server.close());

const post = async (path: string, body: unknown) =>
  (
    await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  ).status;

const monitor = async (credentials?: string) =>
  (
    await fetch(`${base}/monitor`, {
      headers: credentials
        ? { authorization: `Basic ${Buffer.from(credentials).toString('base64')}` }
        : {},
    })
  ).status;

describe('monitorAuth', () => {
  it('requires the configured credentials', async () => {
    expect(await monitor()).toBe(401);
    expect(await monitor('mon')).toBe(401);
    expect(await monitor('mon:wrong')).toBe(401);
    expect(await monitor('mon:p:ss')).toBe(200);
  });
});

describe('authLimiter', () => {
  it('blocks password guessing however the phone or path is written', async () => {
    const phones = ['01711111111', '+8801711111111', '8801711111111'];
    for (let i = 0; i < 10; i++) {
      const path = i % 2 ? '/SignIn' : '/signin/';
      expect(
        await post(path, { identifier: phones[i % 3], password: 'x' }),
      ).toBe(401);
    }
    expect(
      await post('/signin', { identifier: phones[0], password: 'right' }),
    ).toBe(429);
  });

  it('does not affect other accounts from the same IP', async () => {
    expect(
      await post('/signin', { identifier: '01722222222', password: 'right' }),
    ).toBe(200);
  });

  it('does not count successful logins, but does count sent OTPs', async () => {
    const identifier = 'shop@example.com';
    for (let i = 0; i < 15; i++) {
      expect(await post('/signin', { identifier, password: 'right' })).toBe(200);
    }
    for (let i = 0; i < 10; i++) {
      expect(await post('/forgot-password', { identifier })).toBe(200);
    }
    expect(await post('/forgot-password', { identifier })).toBe(429);
  });
});

describe('duplicateSubmissionGuard', () => {
  it('lets only one of two identical orders through', async () => {
    const body = { items: ['a'] };
    const both = await Promise.all([post('/order', body), post('/order', body)]);
    expect(both.sort()).toEqual([201, 409]);
    expect(await post('/order', body)).toBe(409);
    expect(await post('/order', { items: ['b'] })).toBe(201);
  });

  it('allows a retry after a failure', async () => {
    const body = { fail: true };
    expect(await post('/order', body)).toBe(400);
    expect(await post('/order', body)).toBe(400);
  });
});
