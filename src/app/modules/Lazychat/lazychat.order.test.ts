import { describe, expect, it } from 'vitest';
import { deriveCityFromAddress, mergeLineItems } from './lazychat.order';
import { lazychatOrderSchema } from './lazychat.validation';

const sample = {
  id: 71,
  deliveryCharge: '0',
  contact: { name: 'Customer Name', phone: '01700000000', address: 'Gulshan, Dhaka' },
  total_price: 1198,
  note: 'This order was placed by LazyChat AI.',
  payment_method: 'cash_on_delivery',
  payment_status: 'unpaid',
  line_items: [
    { product_id: '2930', sku: '3916', variation_id: '2930', name: 'Cleanser', price: 599, quantity: 2, image: 'imageurl' },
  ],
};

describe('lazychatOrderSchema', () => {
  it('accepts the sample payload from the guide', () => {
    expect(lazychatOrderSchema.safeParse(sample).success).toBe(true);
  });

  it('accepts numeric or string ids and quantities', () => {
    const r = lazychatOrderSchema.safeParse({
      ...sample,
      id: '71',
      line_items: [{ sku: 'A', quantity: '3' }],
    });
    expect(r.success).toBe(true);
  });

  it('rejects missing sku, zero quantity, empty items, short address', () => {
    expect(lazychatOrderSchema.safeParse({ ...sample, line_items: [] }).success).toBe(false);
    expect(lazychatOrderSchema.safeParse({ ...sample, line_items: [{ sku: '', quantity: 1 }] }).success).toBe(false);
    expect(lazychatOrderSchema.safeParse({ ...sample, line_items: [{ sku: 'A', quantity: 0 }] }).success).toBe(false);
    expect(lazychatOrderSchema.safeParse({ ...sample, contact: { ...sample.contact, address: 'x' } }).success).toBe(false);
  });
});

describe('deriveCityFromAddress', () => {
  it('detects Dhaka in English and Bangla', () => {
    expect(deriveCityFromAddress('Gulshan, Dhaka')).toBe('Dhaka');
    expect(deriveCityFromAddress('house 5, DHAKA 1212')).toBe('Dhaka');
    expect(deriveCityFromAddress('মিরপুর, ঢাকা')).toBe('Dhaka');
  });
  it('treats everything else as outside Dhaka', () => {
    expect(deriveCityFromAddress('Agrabad, Chattogram')).toBe('Outside Dhaka');
  });
});

describe('mergeLineItems', () => {
  it('merges repeated skus', () => {
    expect(
      mergeLineItems([
        { sku: 'A', quantity: 1 },
        { sku: 'B', quantity: 2 },
        { sku: 'A', quantity: 3 },
      ]),
    ).toEqual([
      { sku: 'A', quantity: 4 },
      { sku: 'B', quantity: 2 },
    ]);
  });
});
