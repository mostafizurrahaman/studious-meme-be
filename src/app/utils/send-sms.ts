import axios from 'axios';
import httpStatus from 'http-status';
import config from '../config';
import AppError from './AppError';

const SMS_ENDPOINT = 'https://api.bdbulksms.net/api.php?json';

const buildOtpMessage = (otp: string) =>
  `(Malamal.com.bd) আপনার ওটিপি ${otp}। কারো সাথে শেয়ার করবেন না।`;

export const sendSms = async (number: string, otp: string) => {
  const formData = new FormData();

  formData.set('token', config.otpToken!);
  formData.set('message', buildOtpMessage(otp));
  formData.set('to', number);
  try {
    const res = await axios.post(SMS_ENDPOINT, formData);

    return res.data;
  } catch (error) {
    console.log(error);
  }
};

/**
 * Same as sendSms but throws an AppError when the SMS could not be delivered
 * to the gateway, so callers can decide whether the phone channel is mandatory.
 */
export const sendOtpSms = async (number: string, otp: string) => {
  if (!config.otpToken) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'SMS service is not configured.',
    );
  }

  const formData = new FormData();
  formData.set('token', config.otpToken);
  formData.set('message', buildOtpMessage(otp));
  formData.set('to', number);

  let data: unknown;
  try {
    const res = await axios.post(SMS_ENDPOINT, formData, { timeout: 15000 });
    data = res.data;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('SMS send failed:', (error as Error)?.message);
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Failed to send OTP to your phone number. Please try again later.',
    );
  }

  // The gateway answers HTTP 200 even on failure, e.g.
  // [{ "token": "...", "status": "FAILED", "statusmsg": "Invalid Token ..." }]
  const failure = findSmsFailure(data);
  if (failure) {
    // eslint-disable-next-line no-console
    console.error('SMS gateway rejected the message:', failure);
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Failed to send OTP to your phone number. Please try again later.',
    );
  }

  return data;
};

const findSmsFailure = (data: unknown): string | null => {
  const items = Array.isArray(data) ? data : [data];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { status, statusmsg, error } = item as Record<string, unknown>;

    if (typeof status === 'string' && /fail|error|invalid/i.test(status)) {
      return String(statusmsg ?? status);
    }
    if (error) return String(error);
  }

  return null;
};

const toBanglaDigits = (value: string | number) =>
  String(value).replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[Number(d)]);

const ORDER_STATUS_SMS: Record<string, string> = {
  PLACED: 'আপনার অর্ডার {id} গ্রহণ করা হয়েছে। মোট {total} টাকা।',
  CONFIRMED: 'আপনার অর্ডার {id} কনফার্ম হয়েছে।',
  PAID: 'আপনার পেমেন্ট সফল হয়েছে। অর্ডার {id} কনফার্ম হয়েছে। মোট {total} টাকা।',
  PAYMENT_FAILED: 'আপনার অর্ডার {id} এর পেমেন্ট সম্পন্ন হয়নি। অর্ডারটি বাতিল করা হয়েছে।',
  SHIPPED: 'আপনার অর্ডার {id} শিপ করা হয়েছে। শীঘ্রই পৌঁছে যাবে।',
  DELIVERED: 'আপনার অর্ডার {id} ডেলিভারি হয়েছে। ধন্যবাদ।',
  CANCELLED: 'আপনার অর্ডার {id} বাতিল করা হয়েছে।',
};

export const buildOrderStatusMessage = (
  status: string,
  orderId: string,
  total?: number,
): string | null => {
  const template = ORDER_STATUS_SMS[status];
  if (!template) return null;
  const body = template
    .replace('{id}', `#${orderId}`)
    .replace('{total}', toBanglaDigits(Math.round(total ?? 0)));
  return `(Malamal.com.bd) ${body}`;
};

/**
 * Best-effort order SMS in Bangla. Never throws: an SMS problem must not
 * fail or delay an order.
 */
export const sendOrderStatusSms = async (
  number: string | undefined,
  status: string,
  orderId: string,
  total?: number,
) => {
  const message = buildOrderStatusMessage(status, orderId, total);
  if (!number || !message || !config.otpToken) return;

  const formData = new FormData();
  formData.set('token', config.otpToken);
  formData.set('message', message);
  formData.set('to', number);

  try {
    const res = await axios.post(SMS_ENDPOINT, formData, { timeout: 15000 });
    const failure = findSmsFailure(res.data);
    if (failure) {
      // eslint-disable-next-line no-console
      console.error('Order SMS rejected by gateway:', failure);
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Order SMS failed:', (error as Error)?.message);
  }
};
