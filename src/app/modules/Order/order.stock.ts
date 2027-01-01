/* eslint-disable no-console */
import httpStatus from 'http-status';
import { AppError } from '../../utils';
import { notifyProductChanged } from '../Lazychat/lazychat.sync';
import { ProductModel } from '../Product/product.model';
import type { IOrder, IOrderStockLine } from './order.interface';
import { OrderModel } from './order.model';

/*
An order holds stock from creation until it is cancelled. `stockReleasedAt`
marks an order whose stock was given back; it is set and cleared in the same
atomic update as the status, so stock is never returned or taken twice.
*/

type StockOrder = Pick<IOrder, 'orderId' | 'items' | 'reservedStock'>;

// Orders from before `reservedStock` existed fall back to their items.
const getStockLines = (order: StockOrder): IOrderStockLine[] =>
  order.reservedStock ??
  order.items.map(({ product, quantity }) => ({ product, quantity }));

// A null/missing stock means "not tracked": never turn it into a number.
// $gte -Infinity matches numbers only.
const TRACKED = { $gte: -Infinity };

const addStock = async (lines: IOrderStockLine[]) => {
  await Promise.all(
    lines.map(async ({ product, quantity }) => {
      await ProductModel.updateOne(
        { _id: product, stock: TRACKED },
        { $inc: { stock: quantity } },
      );
      notifyProductChanged(product);
    }),
  );
};

/**
 * Takes stock for an order that had released it. With `force` (the customer has
 * already paid) a shortage empties the stock instead of failing.
 */
const takeStock = async (order: StockOrder, force: boolean) => {
  const taken: IOrderStockLine[] = [];

  for (const line of getStockLines(order)) {
    const { product, quantity } = line;
    const updated = await ProductModel.updateOne(
      {
        _id: product,
        stock: { $gte: quantity },
        ...(force ? {} : { isActive: true, isDeleted: { $ne: true } }),
      },
      { $inc: { stock: -quantity } },
    );

    if (updated.modifiedCount === 1) {
      taken.push(line);
      notifyProductChanged(product);
      continue;
    }

    if (force) {
      const emptied = await ProductModel.updateOne(
        { _id: product, stock: { $lt: quantity } },
        { $set: { stock: 0 } },
      );
      if (emptied.matchedCount === 1) {
        console.warn(
          `[Stock] paid order ${order.orderId} needs ${quantity} of product ${String(product)}, more than is in stock`,
        );
        notifyProductChanged(product);
      }
      continue;
    }

    const untracked = await ProductModel.exists({
      _id: product,
      isActive: true,
      isDeleted: { $ne: true },
      stock: { $not: TRACKED },
    });
    if (untracked) continue;

    await addStock(taken);
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'One or more products in this order are no longer in stock.',
    );
  }
};

type OrderFilter = Record<string, unknown>;

/**
 * Cancels an order and returns its stock, once. Returns the order as it was
 * before, or null when it was already cancelled or `guard` did not match.
 * Stock of a delivered order is not returned: the goods are with the customer.
 */
const cancelOrder = async (
  orderId: string,
  set: Partial<Pick<IOrder, 'paymentStatus'>> = {},
  guard: OrderFilter = {},
) => {
  const released = await OrderModel.findOneAndUpdate(
    { $and: [{ orderId, status: { $nin: ['CANCELLED', 'DELIVERED'] } }, guard] },
    { $set: { ...set, status: 'CANCELLED', stockReleasedAt: new Date() } },
    { returnDocument: 'before' },
  ).lean();

  if (released) {
    await addStock(getStockLines(released));
    return released;
  }

  return OrderModel.findOneAndUpdate(
    { $and: [{ orderId, status: 'DELIVERED' }, guard] },
    { $set: { ...set, status: 'CANCELLED' } },
    { returnDocument: 'before' },
  ).lean();
};

/** Reopens an order whose payment failed or expired, so it can be paid again. */
const reopenForPayment = async (orderId: string) => {
  const previous = await OrderModel.findOneAndUpdate(
    {
      orderId,
      status: 'CANCELLED',
      paymentStatus: { $in: ['FAILED', 'CANCELLED'] },
    },
    {
      $set: { status: 'PENDING_PAYMENT', paymentStatus: 'UNPAID' },
      $unset: { stockReleasedAt: 1 },
    },
    { returnDocument: 'before' },
  ).lean();

  if (!previous) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This order can no longer be paid. Please place a new order.',
    );
  }

  if (!previous.stockReleasedAt) return;

  try {
    await takeStock(previous, false);
  } catch (error) {
    await OrderModel.updateOne(
      { orderId },
      {
        $set: {
          status: 'CANCELLED',
          paymentStatus: previous.paymentStatus,
          stockReleasedAt: previous.stockReleasedAt,
        },
      },
    );
    throw error;
  }
};

/**
 * Records a verified payment, once. Returns the order as it was before, or null
 * when it was already paid or refunded.
 */
const markOrderPaid = async (
  orderId: string,
  set: Partial<
    Pick<IOrder, 'paymentGateway' | 'invoiceId' | 'paymentId' | 'transactionId'>
  >,
) => {
  const previous = await OrderModel.findOneAndUpdate(
    { orderId, paymentStatus: { $nin: ['PAID', 'REFUNDED'] } },
    [
      {
        $set: {
          ...set,
          paymentStatus: 'PAID',
          // Keep the progress of an order staff already moved forward
          status: {
            $cond: [
              { $in: ['$status', ['PROCESSING', 'SHIPPED', 'DELIVERED']] },
              '$status',
              'CONFIRMED',
            ],
          },
          updatedAt: '$$NOW',
        },
      },
      { $unset: 'stockReleasedAt' },
    ],
    { returnDocument: 'before', updatePipeline: true },
  ).lean();

  if (previous?.stockReleasedAt) {
    await takeStock(previous, true);
  }

  return previous;
};

export const OrderStock = { cancelOrder, reopenForPayment, markOrderPaid };
