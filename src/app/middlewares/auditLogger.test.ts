import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib', () => ({ verifyToken: vi.fn() }));
vi.mock('../config', () => ({ default: { jwt: {} } }));
vi.mock('../modules/AuditLog/auditLog.service', () => ({ AuditLogService: {} }));

import { sanitizeDetails } from './auditLogger';

describe('sanitizeDetails', () => {
  it('never stores passwords or tokens, whatever their casing', () => {
    expect(
      sanitizeDetails({
        newPassword: 'a',
        oldPassword: 'b',
        nested: { refreshToken: 'c', name: 'kept' },
      }),
    ).toEqual({
      newPassword: '[REDACTED]',
      oldPassword: '[REDACTED]',
      nested: { refreshToken: '[REDACTED]', name: 'kept' },
    });
  });
});
