import { createHash, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import { AppError } from '../../utils';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time comparison (hashing equalises lengths). */
export const isValidBearerKey = (
  authorizationHeader: string | undefined,
  expectedKey: string | undefined,
): boolean => {
  if (!expectedKey || !authorizationHeader) return false;

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return false;

  return timingSafeEqual(sha256(match[1].trim()), sha256(expectedKey));
};

/**
 * Bearer-key guard. If the key is not configured the route is disabled (401),
 * so the integration is off until its env vars are set.
 */
export const requireBearerKey =
  (getKeys: () => Array<string | undefined>) =>
  (req: Request, _res: Response, next: NextFunction) => {
    const authorized = getKeys().some(key =>
      isValidBearerKey(req.headers.authorization, key),
    );

    if (!authorized) {
      return next(new AppError(httpStatus.UNAUTHORIZED, 'Unauthorized'));
    }
    next();
  };
