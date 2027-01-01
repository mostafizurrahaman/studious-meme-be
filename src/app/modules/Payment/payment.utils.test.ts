import { describe, expect, it } from 'vitest';
import { canChangeOrderStatus } from '../Order/order.utils';
import {
  isInvoiceReusable,
  isSameAmount,
  resolveInvoiceStatus,
} from './payment.utils';

describe('resolveInvoiceStatus', () => {
  it('recognises a paid invoice as documented by PortPos', () => {
    expect(resolveInvoiceStatus('ACCEPTED', 'APPROVED')).toBe('PAID');
    expect(resolveInvoiceStatus('paid')).toBe('PAID');
  });

  it('does not treat an accepted but unapproved invoice as paid', () => {
    expect(resolveInvoiceStatus('ACCEPTED')).toBe('UNKNOWN');
    expect(resolveInvoiceStatus('ACCEPTED', 'DECLINED')).toBe('UNKNOWN');
  });

  it('separates failed, pending and unknown', () => {
    expect(resolveInvoiceStatus('REJECTED')).toBe('FAILED');
    expect(resolveInvoiceStatus(undefined, 'FAILED')).toBe('FAILED');
    expect(resolveInvoiceStatus('PENDING')).toBe('PENDING');
    expect(resolveInvoiceStatus()).toBe('PENDING');
    expect(resolveInvoiceStatus('SOMETHING_NEW')).toBe('UNKNOWN');
  });
});

describe('payment helpers', () => {
  it('compares money with tolerance', () => {
    expect(isSameAmount(Number('1130.00'), 1130)).toBe(true);
    expect(isSameAmount(0.1 + 0.2, 0.3)).toBe(true);
    expect(isSameAmount(10, 1130)).toBe(false);
    expect(isSameAmount(NaN, NaN)).toBe(false);
  });

  it('reuses only invoices that are still valid', () => {
    const now = Date.now();
    expect(isInvoiceReusable(new Date(now - 10 * 60_000), now)).toBe(true);
    expect(isInvoiceReusable(new Date(now - 55 * 60_000), now)).toBe(false);
    expect(isInvoiceReusable(undefined, now)).toBe(false);
  });
});

describe('canChangeOrderStatus', () => {
  it('keeps cancelled and delivered orders final', () => {
    expect(canChangeOrderStatus('CANCELLED', 'PLACED')).toBe(false);
    expect(canChangeOrderStatus('DELIVERED', 'PLACED')).toBe(false);
  });

  it('lets staff move open orders but not back to waiting for payment', () => {
    expect(canChangeOrderStatus('PLACED', 'CONFIRMED')).toBe(true);
    expect(canChangeOrderStatus('PENDING_PAYMENT', 'CANCELLED')).toBe(true);
    expect(canChangeOrderStatus('PLACED', 'PENDING_PAYMENT')).toBe(false);
  });
});
