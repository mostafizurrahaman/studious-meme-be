import { describe, it, expect } from 'vitest';
import {
  identifierFilter,
  isValidBdPhone,
  maskPhone,
  normalizeEmail,
  normalizePhone,
} from './user.identifier';

describe('user.identifier', () => {
  it('normalizes BD phone formats to 01XXXXXXXXX', () => {
    expect(normalizePhone('01712345678')).toBe('01712345678');
    expect(normalizePhone('+8801712345678')).toBe('01712345678');
    expect(normalizePhone('8801712345678')).toBe('01712345678');
    expect(normalizePhone(' 017-1234 5678 ')).toBe('01712345678');
    expect(normalizePhone('1712345678')).toBe('01712345678');
  });

  it('treats N/A and empty values as no phone', () => {
    expect(normalizePhone('N/A')).toBeUndefined();
    expect(normalizePhone('  ')).toBeUndefined();
    expect(normalizePhone(undefined)).toBeUndefined();
  });

  it('validates BD mobile numbers', () => {
    expect(isValidBdPhone('01712345678')).toBe(true);
    expect(isValidBdPhone('01212345678')).toBe(false);
    expect(isValidBdPhone('0171234567')).toBe(false);
    expect(isValidBdPhone(undefined)).toBe(false);
  });

  it('normalizes email and drops empty values', () => {
    expect(normalizeEmail('  John@Example.COM ')).toBe('john@example.com');
    expect(normalizeEmail('   ')).toBeUndefined();
  });

  it('builds a filter by identifier type', () => {
    expect(identifierFilter('John@Example.com')).toEqual({
      email: 'john@example.com',
    });
    expect(identifierFilter('+8801712345678')).toEqual({ phone: '01712345678' });
  });

  it('masks phone numbers', () => {
    expect(maskPhone('01712345678')).toBe('0171****78');
  });
});
