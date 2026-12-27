/* eslint-disable no-console */
import httpStatus from 'http-status';
import config from '../../config';
import { AppError } from '../../utils';
import { OrderModel } from '../Order/order.model';
import { OrderService } from '../Order/order.service';
import { normalizePhone } from '../User/user.identifier';
import UserModel from '../User/user.model';
import type { TLazychatOrderPayload } from './lazychat.validation';

const SOURCE = 'LAZYCHAT' as const;

/**
 * Shipping is priced per city: only the exact city "Dhaka" is inside Dhaka.
 * Lazychat sends just a free-text address, so detect Dhaka in it.
 */
export const deriveCityFromAddress = (address: string): string =>
  /dhaka|ঢাকা/i.test(address) ? 'Dhaka' : 'Outside Dhaka';

/** Same SKU on several lines becomes one line (stock is checked per SKU). */
export const mergeLineItems = (
  lineItems: TLazychatOrderPayload['line_items'],
) => {
  const merged = new Map<string, number>();
  for (const item of lineItems) {
    merged.set(item.sku, (merged.get(item.sku) ?? 0) + item.quantity);
  }
  return [...merged].map(([sku, quantity]) => ({ sku, quantity }));
};

const toResult = (order: { orderId: string; total: number; status: string }) => ({
  orderId: order.orderId,
  total: order.total,
  status: order.status,
});

const createOrder = async (payload: TLazychatOrderPayload) => {
  const externalOrderId = String(payload.id);

  // Lazychat retries failed calls: the same external id returns the existing order.
  const existing = await OrderModel.findOne({
    source: SOURCE,
    externalOrderId,
  }).lean();
  if (existing) return { created: false, order: toResult(existing) };

  const method = payload.payment_method.trim().toLowerCase();
  if (!['cash_on_delivery', 'cod'].includes(method)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Only cash_on_delivery orders are supported.',
    );
  }

  if (!config.lazychat.system_user_id) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Lazychat order user is not configured.',
    );
  }
  const systemUser = await UserModel.findById(config.lazychat.system_user_id);
  if (!systemUser) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Lazychat order user was not found.',
    );
  }

  const { contact } = payload;
  const noteParts = [
    payload.note?.trim(),
    `Lazychat order #${externalOrderId}`,
    payload.total_price !== undefined
      ? `Lazychat total: ${payload.total_price}`
      : undefined,
    payload.deliveryCharge !== undefined
      ? `Lazychat delivery: ${payload.deliveryCharge}`
      : undefined,
  ].filter(Boolean);

  try {
    const order = await OrderService.createOrderIntoDB(
      systemUser,
      {
        items: mergeLineItems(payload.line_items),
        customer: {
          name: contact.name,
          phone: normalizePhone(contact.phone) ?? contact.phone,
          address: contact.address,
          city: deriveCityFromAddress(contact.address),
          note: noteParts.join(' | '),
        },
        paymentMethod: 'CASH_ON_DELIVERY',
      },
      {
        source: SOURCE,
        externalOrderId,
        allowBelowCodMinimum: true,
        skipTracking: true,
      },
    );

    // Prices/delivery are always recomputed from our catalog; flag any difference.
    if (
      payload.total_price !== undefined &&
      Math.round(payload.total_price) !== Math.round(order.total)
    ) {
      console.warn(
        `[Lazychat] order ${order.orderId}: Lazychat total ${payload.total_price} differs from computed ${order.total}`,
      );
    }

    return { created: true, order: toResult(order) };
  } catch (error) {
    // Two concurrent deliveries of the same order: the unique index lets one win.
    if ((error as { code?: number }).code === 11000) {
      const winner = await OrderModel.findOne({
        source: SOURCE,
        externalOrderId,
      }).lean();
      if (winner) return { created: false, order: toResult(winner) };
    }
    throw error;
  }
};

export const LazychatOrderService = { createOrder };
