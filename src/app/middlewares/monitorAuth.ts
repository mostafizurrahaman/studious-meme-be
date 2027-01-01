import { createHash, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import config from '../config';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

// Hash first so both buffers have the same length
const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

/** HTTP Basic auth for /monitor. Closed when the credentials are not configured. */
export const monitorAuth = (req: Request, res: Response, next: NextFunction) => {
  const { username, password } = config.monitor;

  if (!username || !password) {
    res.status(404).send('Not found');
    return;
  }

  const [scheme, encoded = ''] = (req.headers.authorization ?? '').split(' ');
  const decoded =
    scheme.toLowerCase() === 'basic'
      ? Buffer.from(encoded, 'base64').toString('utf8')
      : '';
  const separator = decoded.indexOf(':');
  const validUser = safeEqual(decoded.slice(0, Math.max(separator, 0)), username);
  const validPassword = safeEqual(decoded.slice(separator + 1), password);

  res.setHeader('Cache-Control', 'no-store');

  if (separator < 0 || !validUser || !validPassword) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Monitor", charset="UTF-8"');
    res.status(401).send('Authentication required');
    return;
  }

  next();
};
