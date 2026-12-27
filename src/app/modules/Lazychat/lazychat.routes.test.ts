import type { Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../config', async importOriginal => {
  const actual = await importOriginal<typeof import('../../config')>();
  return {
    default: {
      ...actual.default,
      lazychat: {
        products_api_key: 'products-key',
        order_api_key: 'order-key',
        bootstrap_token: 'boot-token',
      },
    },
  };
});

const getProductsPage = vi.fn(async (page: number, perPage: number) => ({
  metadata: { total: 1, page, per_page: perPage },
  products: [{ id: 'abc' }],
}));
vi.mock('./lazychat.service', () => ({
  LazychatService: { getProductsPage: (...a: [number, number]) => getProductsPage(...a) },
}));

const createOrder = vi.fn(async () => ({
  created: true,
  order: { orderId: 'ORD-1', total: 100, status: 'PLACED' },
}));
vi.mock('./lazychat.order', () => ({
  LazychatOrderService: { createOrder: () => createOrder() },
}));

import { LazychatRoutes } from './lazychat.routes';
import { globalErrorHandler } from '../../utils';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/lazychat', LazychatRoutes);
  app.use(globalErrorHandler);
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/lazychat`;
});

afterAll(() => {
  server.close();
});

const orderBody = {
  id: 71,
  contact: { name: 'Customer Name', phone: '01700000000', address: 'Gulshan, Dhaka' },
  payment_method: 'cash_on_delivery',
  line_items: [{ sku: '3916', quantity: 2 }],
};

describe('GET /lazychat/products', () => {
  it('answers 401 without a key or with a wrong key', async () => {
    expect((await fetch(`${base}/products`)).status).toBe(401);
    expect(
      (await fetch(`${base}/products`, { headers: { Authorization: 'Bearer nope' } })).status,
    ).toBe(401);
    // the order key must not open the product API
    expect(
      (await fetch(`${base}/products`, { headers: { Authorization: 'Bearer order-key' } })).status,
    ).toBe(401);
  });

  it('returns { metadata, products } with the key, with paging', async () => {
    const res = await fetch(`${base}/products?page=2&per_page=10`, {
      headers: { Authorization: 'Bearer products-key', 'X-LazyChat-Domain': 'lazychat.io' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      metadata: { total: 1, page: 2, per_page: 10 },
      products: [{ id: 'abc' }],
    });
    expect(getProductsPage).toHaveBeenLastCalledWith(2, 10);
  });

  it('accepts the bootstrap token and clamps a bad per_page', async () => {
    const res = await fetch(`${base}/products?per_page=9999`, {
      headers: { Authorization: 'Bearer boot-token' },
    });
    expect(res.status).toBe(200);
    expect(getProductsPage).toHaveBeenLastCalledWith(1, 50);
  });
});

describe('POST /lazychat/orders', () => {
  const post = (body: unknown, key?: string) =>
    fetch(`${base}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it('answers 401 without the order key (product key does not work)', async () => {
    expect((await post(orderBody)).status).toBe(401);
    expect((await post(orderBody, 'products-key')).status).toBe(401);
  });

  it('answers 2xx for a valid order', async () => {
    const res = await post(orderBody, 'order-key');
    expect(res.status).toBe(201);
    expect((await res.json()).data.orderId).toBe('ORD-1');
  });

  it('answers 4xx (never 2xx) for an invalid payload', async () => {
    const res = await post({ ...orderBody, line_items: [] }, 'order-key');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});
