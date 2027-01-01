import { describe, expect, it } from 'vitest';
import { buildCouponCheckoutBase } from '../Coupon/coupon.utils';
import { resolveWeightKg } from './order.utils';
import { OrderValidation } from './order.validation';

describe('resolveWeightKg', () => {
  it('falls back to 1 kg when the weight is missing or unusable', () => {
    for (const value of [0, -1, NaN, null, undefined]) {
      expect(resolveWeightKg(value)).toBe(1);
    }
  });

  it('keeps a valid weight', () => {
    expect(resolveWeightKg(0.01)).toBe(0.01);
    expect(resolveWeightKg(85)).toBe(85);
  });
});

describe('checkout totals', () => {
  it('charges shipping for a product stored with weight 0', () => {
    const base = buildCouponCheckoutBase({
      items: [{ unitPrice: 24050, quantity: 2, weightKg: 0 }],
      city: 'Dhaka',
    });

    expect(base.totalWeightKg).toBe(2);
    expect(base.baseShippingCharge).toBe(100);
  });
});

describe('createOrderSchema tracking data', () => {
  const parse = (trackingData: Record<string, unknown>) =>
    OrderValidation.createOrderSchema.parse({
      body: {
        items: [{ sku: 'A', quantity: 1 }],
        customer: {
          name: 'Test User',
          phone: '01700000000',
          address: 'House 1, Road 2',
          city: 'Dhaka',
        },
        paymentMethod: 'COD',
        trackingData,
      },
    }).body.trackingData;

  it('accepts long Facebook click ids and user agents', () => {
    const data = { fbc: 'a'.repeat(450), userAgent: 'M'.repeat(520) };
    expect(parse(data)).toEqual(data);
  });

  it('drops oversized values instead of rejecting the order', () => {
    const data = parse({ fbc: 'a'.repeat(5000), fbp: 'fb.1.2.3' });
    expect(data?.fbc).toBeUndefined();
    expect(data?.fbp).toBe('fb.1.2.3');
  });
});
