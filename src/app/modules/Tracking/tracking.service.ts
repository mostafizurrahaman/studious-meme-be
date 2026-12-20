import axios from 'axios';
import crypto from 'crypto';
import config from '../../config';
import { OrderModel } from '../Order/order.model';
import { IOrder } from '../Order/order.interface';

/**
 * Server-side tracking (GA4 Measurement Protocol + Meta Conversions API).
 *
 * The browser Pixel and this service share one event id per order
 * (`purchase_<orderId>`) so Meta de-duplicates the two Purchase events.
 * GA4 de-duplicates purchases by `transaction_id` (= orderId).
 *
 * Nothing here ever throws: tracking must never break an order or payment.
 */

const REQUEST_TIMEOUT_MS = 5000;

export const getPurchaseEventId = (orderId: string) => `purchase_${orderId}`;

const sha256 = (value?: string | null) => {
  const normalized = value?.trim().toLowerCase();
  return normalized
    ? crypto.createHash('sha256').update(normalized).digest('hex')
    : undefined;
};

// Bangladesh numbers: 01XXXXXXXXX -> 8801XXXXXXXXX (digits only, as Meta expects)
const normalizePhone = (phone?: string | null) => {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (!digits) return undefined;
  if (digits.startsWith('880')) return digits;
  if (digits.startsWith('0')) return `880${digits.slice(1)}`;
  return digits;
};

const splitName = (name?: string | null) => {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return {
    first: parts[0],
    last: parts.length > 1 ? parts[parts.length - 1] : undefined,
  };
};

const compact = <T extends Record<string, unknown>>(obj: T) =>
  Object.fromEntries(
    Object.entries(obj).filter(
      ([, v]) => v !== undefined && v !== null && v !== '',
    ),
  );

const sendGa4Purchase = async (order: IOrder) => {
  const { ga4MeasurementId, ga4ApiSecret } = config.tracking;

  if (!ga4MeasurementId || !ga4ApiSecret) return false;

  await axios.post(
    'https://www.google-analytics.com/mp/collect',
    {
      client_id: order.trackingData?.gaClientId || `server.${order.orderId}`,
      user_id: order.user ? String(order.user) : undefined,
      events: [
        {
          name: 'purchase',
          params: {
            transaction_id: order.orderId,
            value: order.total,
            currency: order.currency || 'BDT',
            shipping: order.shippingCharge ?? order.delivery ?? 0,
            coupon: order.couponCode || undefined,
            items: order.items.map(item => ({
              item_id: String(item.product),
              item_name: item.title,
              item_brand: item.brand,
              item_category: item.category,
              price: item.unitPrice,
              quantity: item.quantity,
            })),
          },
        },
      ],
    },
    {
      params: { measurement_id: ga4MeasurementId, api_secret: ga4ApiSecret },
      timeout: REQUEST_TIMEOUT_MS,
    },
  );

  return true;
};

const sendMetaPurchase = async (order: IOrder) => {
  const { metaPixelId, metaAccessToken, metaTestEventCode, metaApiVersion } =
    config.tracking;

  if (!metaPixelId || !metaAccessToken) return false;

  const { first, last } = splitName(order.customer?.name);
  const tracking = order.trackingData;

  const userData = compact({
    em: [sha256(order.customer?.email)].filter(Boolean),
    ph: [sha256(normalizePhone(order.customer?.phone))].filter(Boolean),
    fn: [sha256(first)].filter(Boolean),
    ln: [sha256(last)].filter(Boolean),
    ct: [sha256(order.customer?.city?.replace(/\s+/g, ''))].filter(Boolean),
    country: [sha256('bd')],
    external_id: order.user ? [sha256(String(order.user))] : undefined,
    client_ip_address: tracking?.clientIp,
    client_user_agent: tracking?.userAgent,
    fbp: tracking?.fbp,
    fbc: tracking?.fbc,
  });

  await axios.post(
    `https://graph.facebook.com/${metaApiVersion}/${metaPixelId}/events`,
    {
      data: [
        {
          event_name: 'Purchase',
          event_time: Math.floor(Date.now() / 1000),
          event_id: getPurchaseEventId(order.orderId),
          action_source: 'website',
          event_source_url: tracking?.eventSourceUrl,
          user_data: userData,
          custom_data: {
            currency: order.currency || 'BDT',
            value: order.total,
            order_id: order.orderId,
            content_type: 'product',
            content_ids: order.items.map(item => String(item.product)),
            contents: order.items.map(item => ({
              id: String(item.product),
              quantity: item.quantity,
              item_price: item.unitPrice,
            })),
            num_items: order.items.reduce((sum, i) => sum + i.quantity, 0),
          },
        },
      ],
      ...(metaTestEventCode ? { test_event_code: metaTestEventCode } : {}),
    },
    {
      params: { access_token: metaAccessToken },
      timeout: REQUEST_TIMEOUT_MS,
    },
  );

  return true;
};

const describeError = (error: unknown) =>
  axios.isAxiosError(error)
    ? (error.response?.data ?? error.message)
    : (error as Error)?.message;

/**
 * Fires the Purchase event to GA4 and Meta CAPI exactly once per order.
 * The order is "claimed" atomically first, so the IPN and the success-page
 * verification racing each other cannot both send it.
 */
const trackPurchase = async (orderId: string) => {
  try {
    const { ga4MeasurementId, metaPixelId } = config.tracking;
    if (!ga4MeasurementId && !metaPixelId) return;

    const order = await OrderModel.findOneAndUpdate(
      { orderId, purchaseTrackedAt: { $exists: false } },
      { $set: { purchaseTrackedAt: new Date() } },
      { returnDocument: 'after' },
    ).lean<IOrder>();

    if (!order) return; // already tracked (or order missing)

    const [ga4, meta] = await Promise.allSettled([
      sendGa4Purchase(order),
      sendMetaPurchase(order),
    ]);

    if (ga4.status === 'rejected') {
      // eslint-disable-next-line no-console
      console.error('[GA4 tracking] failed:', describeError(ga4.reason));
    }
    if (meta.status === 'rejected') {
      // eslint-disable-next-line no-console
      console.error('[Meta CAPI] failed:', describeError(meta.reason));
    }

    // Both attempts errored: release the claim so a later trigger can retry.
    const sent = [ga4, meta].some(r => r.status === 'fulfilled' && r.value);
    const failed = [ga4, meta].some(r => r.status === 'rejected');
    if (!sent && failed) {
      await OrderModel.updateOne(
        { orderId },
        { $unset: { purchaseTrackedAt: 1 } },
      );
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[Tracking] unexpected error:', describeError(error));
  }
};

export const TrackingService = { trackPurchase };
