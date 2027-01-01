import { createHash } from 'crypto';
import { type NextFunction, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import httpStatus from 'http-status';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import config from '../config';
import { normalizeEmail, normalizePhone } from '../modules/User/user.identifier';
import { AppError } from '../utils';

/*
The storefront calls this API from the Next.js server, so every shopper shares
that server's IP. Limits are therefore keyed by account (phone/email/user id),
never by IP: an IP limit would lock out the whole site at once.

Counters live in memory, which is correct for the single PM2 instance
(ecosystem.config.js). Use a shared store before running more instances.
*/

const MINUTE = 60 * 1000;

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/** The account an unauthenticated auth request is about, or '' when unknown. */
export const getAuthSubject = (req: Request): string => {
  const body = (req.body ?? {}) as Record<string, unknown>;

  const token = text(body.token) || text(body.resetPasswordToken);
  if (token) {
    const payload = jwt.decode(token) as JwtPayload | null;
    return String(payload?._id ?? payload?.email ?? sha256(token));
  }

  // Signup is identified by its phone; the other routes by identifier ?? legacy key
  const raw = req.route?.path === '/signup'
    ? text(body.phone)
    : text(body.identifier ?? body.userEmail ?? body.email);
  if (!raw) return '';

  return raw.includes('@')
    ? (normalizeEmail(raw) ?? raw)
    : (normalizePhone(raw) ?? raw);
};

const tooManyRequests = (
  _req: Request,
  _res: Response,
  next: NextFunction,
) => {
  next(
    new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      'Too many requests, please try again later.',
    ),
  );
};

// Only failures count here, so a busy account is not locked out by normal use.
const COUNT_FAILURES_ONLY = /\/(signin|verify-[a-z-]*otp)$/;

// Login/OTP guessing and OTP SMS cost: 10 per account, per route, per 15 minutes
export const authLimiter = rateLimit({
  windowMs: 15 * MINUTE,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => !getAuthSubject(req),
  // route.path, not the url: /SignIn and /signin/ are the same route
  keyGenerator: (req) => `${req.route?.path}:${getAuthSubject(req)}`,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) =>
    res.statusCode < 400 &&
    COUNT_FAILURES_ONLY.test(String(req.route?.path)),
  handler: tooManyRequests,
});

const createUserLimiter = (limit: number) =>
  rateLimit({
    windowMs: MINUTE,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => !req.user?._id,
    keyGenerator: (req) => String(req.user._id),
    handler: tooManyRequests,
  });

// These must run after auth(), which sets req.user
export const actionLimiter = createUserLimiter(120);
export const adminLimiter = createUserLimiter(300);
export const paymentLimiter = createUserLimiter(10);

// Opened directly in a browser, so here the IP does identify the caller
export const monitorLimiter = rateLimit({
  windowMs: 15 * MINUTE,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
  handler: tooManyRequests,
});

const passThrough = (_req: Request, _res: Response, next: NextFunction) =>
  next();

// Anonymous catalog traffic all comes from the Next.js server IP (see above):
// limit it at Cloudflare, where the real visitor IP is known.
export const globalLimiter = passThrough;
export const publicLimiter = passThrough;

// Kept for the existing route definitions; the per-account limiters cover it.
export const burstProtection =
  (_scope?: string, _windowMs?: number, _maxBursts?: number) => passThrough;

const recentSubmissions = new Map<string, NodeJS.Timeout | null>();

/**
 * Rejects an identical request (same user, route and body) while the first one
 * is running and for `holdMs` after it succeeds. A failed request can be
 * retried immediately.
 */
export const duplicateSubmissionGuard =
  (holdMs = 0) =>
  (req: Request, res: Response, next: NextFunction) => {
    const key = sha256(
      JSON.stringify([
        req.method,
        req.originalUrl.split('?')[0],
        req.user?._id ? String(req.user._id) : req.ip,
        req.body ?? null,
      ]),
    );

    if (recentSubmissions.has(key)) {
      next(
        new AppError(
          httpStatus.CONFLICT,
          'Duplicate request detected. Please wait a moment before retrying.',
        ),
      );
      return;
    }

    recentSubmissions.set(key, null);
    res.once('close', () => {
      if (holdMs > 0 && res.writableFinished && res.statusCode < 400) {
        const timer = setTimeout(() => recentSubmissions.delete(key), holdMs);
        timer.unref();
        recentSubmissions.set(key, timer);
      } else {
        recentSubmissions.delete(key);
      }
    });

    next();
  };

const normalizeIp = (value: string) => value.replace(/^::ffff:/, '').trim();

const getClientIp = (req: Request) => {
  const forwarded = req.headers['x-forwarded-for'];
  const headerIp = Array.isArray(forwarded) ? forwarded[0] : forwarded;

  return normalizeIp(
    headerIp
      ? String(headerIp).split(',')[0]
      : req.ip || req.socket.remoteAddress || 'unknown',
  );
};

// Only a first filter: x-forwarded-for can be forged. What makes an IPN
// trustworthy is the check against PortPos in PaymentService.handlePortPosIpn.
export const paymentWebhookGuard = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const allowlist = config.portpos.webhook_ip_allowlist
    ? config.portpos.webhook_ip_allowlist
        .split(',')
        .map((ip) => normalizeIp(ip))
        .filter(Boolean)
    : [];

  if (allowlist.length > 0 && !allowlist.includes(getClientIp(req))) {
    next(new AppError(httpStatus.FORBIDDEN, 'Webhook source is not allowed.'));
    return;
  }

  next();
};
