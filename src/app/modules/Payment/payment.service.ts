import httpStatus from 'http-status';
import type { Types } from 'mongoose';
import { AppError } from '../../utils';
import config from '../../config';
import { IUser } from '../User/user.interface';
import UserModel from '../User/user.model';
import { Payment } from './payment.model';
import { OrderModel } from '../Order/order.model';
import { OrderService } from '../Order/order.service';
import { OrderStock } from '../Order/order.stock';
import { PortPosService } from './portpos.service';
import { sendOrderConfirmationEmail, sendOrderStatusSms } from '../../utils';
import { normalizePhone } from '../User/user.identifier';
import { TrackingService } from '../Tracking/tracking.service';
import { CartService } from '../Cart/cart.service';
import {
  isInvoiceReusable,
  isSameAmount,
  resolveInvoiceStatus,
} from './payment.utils';

type PortPosInitiationResult = {
  orderId: string;
  invoiceId: string;
  paymentUrl: string;
  transactionId: string;
};

type GatewayPayload = Record<string, unknown>;

type PaymentRecordLike = {
  _id: Types.ObjectId;
  invoiceId?: string;
  transactionId: string;
  gatewayUrl?: string;
  paymentUrl?: string;
  status: string;
  amount: number;
  order: Types.ObjectId;
  refundedAmount?: number;
  invoiceCreatedAt?: Date;
  createdAt?: Date;
};

type PortPosOrderLean = {
  _id: Types.ObjectId;
  orderId: string;
  user: unknown;
  items: Array<{
    product: unknown;
    title: string;
    sku: string;
    quantity: number;
    lineTotal: number;
  }>;
  customer: {
    name: string;
    phone: string;
    email?: string;
    address: string;
    city: string;
    note?: string;
  };
  subtotal: number;
  discount: number;
  delivery: number;
  shippingZone: string;
  shippingCharge: number;
  totalWeightKg: number;
  codEligible: boolean;
  codReasons: string[];
  total: number;
  totalAmount?: number;
  payableAmount?: number;
  currency?: string;
  paymentMethod: string;
  paymentGateway?: string;
  paymentStatus: string;
  status?: string;
  paymentId?: unknown;
  invoiceId?: string;
  transactionId?: string;
  gatewayUrl?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

const resolveOrderNotificationEmail = async (order: PortPosOrderLean) => {
  const customerEmail =
    typeof order.customer.email === 'string' ? order.customer.email.trim() : '';

  if (customerEmail) {
    return customerEmail;
  }

  const userId =
    typeof order.user === 'string' ? order.user : String(order.user);
  const user = await UserModel.findById(userId).select('email').lean();

  return typeof user?.email === 'string' ? user.email.trim() : '';
};

const requirePortPosConfig = () => {
  if (!config.portpos.app_key || !config.portpos.secret_key) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'PortPOS credentials are not configured.',
    );
  }

  if (!config.urls.backend_public || !config.urls.frontend_app) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Public app URLs are not configured.',
    );
  }
};

const normalizeAmount = (value: number | string | undefined) => {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount : 0;
};

const getInvoiceIdFromPayload = (payload: GatewayPayload) => {
  const candidate =
    payload.invoice_id ??
    payload.invoice ??
    payload.invoiceId ??
    payload.reference;
  return typeof candidate === 'string' ? candidate : '';
};

const getOrderAmount = (order: PortPosOrderLean) =>
  normalizeAmount(order.payableAmount ?? order.totalAmount ?? order.total);

const getReferenceFromPayload = (payload: GatewayPayload) => {
  const candidate =
    payload.reference ??
    (payload.order as { reference?: unknown } | undefined)?.reference;
  return typeof candidate === 'string' ? candidate : '';
};

const buildPaymentRecordPayload = (
  order: PortPosOrderLean,
  transactionId: string,
) => ({
  user: order.user,
  order: order._id,
  amount: normalizeAmount(
    order.payableAmount ?? order.totalAmount ?? order.total,
  ),
  currency: order.currency ?? 'BDT',
  status: 'INITIATED' as const,
  gateway: 'PORTPOS' as const,
  transactionId,
  gatewayUrl: order.gatewayUrl,
  paymentUrl: order.gatewayUrl,
});

// 1. initiatePortPosPayment
const initiatePortPosPayment = async (
  user: IUser,
  orderId: string,
): Promise<PortPosInitiationResult> => {
  requirePortPosConfig();

  const order = (await OrderModel.findOne({
    orderId,
    user: user._id,
  }).lean()) as PortPosOrderLean | null;

  if (!order) {
    throw new AppError(httpStatus.NOT_FOUND, 'Order not found!');
  }

  if (order.paymentMethod !== 'PORTPOS') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This order is not configured for PortPOS payment.',
    );
  }

  if (order.paymentStatus === 'PAID') {
    throw new AppError(httpStatus.BAD_REQUEST, 'This order is already paid.');
  }

  const existingPayment = (await Payment.findOne({ order: order._id })
    .sort({ createdAt: -1 })
    .lean()) as PaymentRecordLike | null;

  if (existingPayment?.invoiceId && existingPayment.status === 'INITIATED') {
    if (
      order.status === 'PENDING_PAYMENT' &&
      isInvoiceReusable(
        existingPayment.invoiceCreatedAt ?? existingPayment.createdAt,
      )
    ) {
      return {
        orderId,
        invoiceId: existingPayment.invoiceId,
        paymentUrl:
          existingPayment.paymentUrl || existingPayment.gatewayUrl || '',
        transactionId: existingPayment.transactionId,
      };
    }

    // The old invoice may have been paid without us hearing about it: never
    // ask the customer to pay a second time.
    const settled = await settleInvoice(order, existingPayment, {}, false);
    if (settled === 'PAID') {
      throw new AppError(httpStatus.BAD_REQUEST, 'This order is already paid.');
    }
    if (settled === 'UNKNOWN') {
      throw new AppError(
        httpStatus.CONFLICT,
        'Your last payment is still being checked. Please contact us before paying again.',
      );
    }
  }

  const fresh = await OrderModel.findOne({ orderId }).select('status').lean();
  if (fresh?.status === 'CANCELLED') {
    await OrderStock.reopenForPayment(orderId);
  } else if (fresh?.status !== 'PENDING_PAYMENT') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This order is not waiting for payment.',
    );
  }

  // One payment record per attempt, so a late notification for an older
  // invoice still finds its own record.
  const transactionId = `PORTPOS-${order.orderId}-${Date.now()}`;

  const paymentRecord = await Payment.findOneAndUpdate(
    { transactionId },
    buildPaymentRecordPayload(order, transactionId),
    { upsert: true, returnDocument: 'after', runValidators: true },
  );

  let createdInvoice;

  try {
    createdInvoice = await PortPosService.createInvoice(
      {
        ...order,
        payableAmount: normalizeAmount(
          order.payableAmount ?? order.totalAmount ?? order.total,
        ),
        currency: order.currency ?? 'BDT',
      },
      user,
    );
  } catch (error) {
    await Payment.findByIdAndUpdate(paymentRecord?._id, {
      status: 'FAILED',
      failedAt: new Date(),
      gatewayPayload:
        error instanceof Error ? { message: error.message } : undefined,
    });

    // Without an invoice the order cannot be paid: give the stock back
    await OrderStock.cancelOrder(orderId, { paymentStatus: 'FAILED' });

    throw error;
  }

  const updatedPayment = await Payment.findOneAndUpdate(
    { _id: paymentRecord?._id },
    {
      invoiceId: createdInvoice.invoiceId,
      invoiceCreatedAt: new Date(),
      paymentUrl: createdInvoice.paymentUrl,
      gatewayUrl: createdInvoice.paymentUrl,
      rawInitResponse: createdInvoice.rawResponse as Record<string, unknown>,
      gatewayPayload: createdInvoice.rawResponse as Record<string, unknown>,
    },
    { returnDocument: 'after', runValidators: true },
  );

  const paymentIdentifier = updatedPayment?._id ?? paymentRecord?._id;

  await OrderService.updateOrderPaymentIntoDB(order.orderId, {
    ...(paymentIdentifier ? { paymentId: String(paymentIdentifier) } : {}),
    invoiceId: createdInvoice.invoiceId,
    paymentGateway: 'PORTPOS',
    paymentStatus: 'UNPAID',
    transactionId,
    gatewayUrl: createdInvoice.paymentUrl,
    status: 'PENDING_PAYMENT',
    payableAmount: normalizeAmount(
      order.payableAmount ?? order.totalAmount ?? order.total,
    ),
    totalAmount: normalizeAmount(
      order.payableAmount ?? order.totalAmount ?? order.total,
    ),
    currency: order.currency ?? 'BDT',
  });

  return {
    orderId,
    invoiceId: createdInvoice.invoiceId,
    paymentUrl: createdInvoice.paymentUrl,
    transactionId,
  };
};

// helper: finalizePaymentFromGateway
const finalizePaymentFromGateway = async (
  order: PortPosOrderLean,
  payment: PaymentRecordLike | null,
  payload: GatewayPayload,
  verifiedResponse: Record<string, unknown>,
  finalStatus: 'PAID' | 'FAILED' | 'CANCELLED',
  notifyFailure = true,
) => {
  const orderStatus = finalStatus === 'PAID' ? 'CONFIRMED' : 'CANCELLED';

  if (payment) {
    await Payment.findByIdAndUpdate(payment._id, {
      status: finalStatus,
      rawIpnPayload: payload,
      rawVerifyResponse: verifiedResponse,
      gatewayPayload: verifiedResponse,
      ...(finalStatus === 'PAID'
        ? { paidAt: new Date() }
        : { failedAt: new Date() }),
    });
  }

  let isFirstTransition = false;

  if (finalStatus === 'PAID') {
    const previous = await OrderStock.markOrderPaid(order.orderId, {
      paymentGateway: 'PORTPOS',
      ...(payment
        ? {
            invoiceId: payment.invoiceId,
            paymentId: payment._id,
            transactionId: payment.transactionId,
          }
        : {}),
    });
    isFirstTransition = previous !== null;

    // Idempotent (claimed atomically per order), so repeat IPNs are safe
    void TrackingService.trackPurchase(order.orderId);
  } else if (!payment?.invoiceId || payment.invoiceId === order.invoiceId) {
    // An older invoice failing must not cancel an order with a newer one
    const previous = await OrderStock.cancelOrder(
      order.orderId,
      { paymentStatus: finalStatus },
      { status: 'PENDING_PAYMENT', paymentStatus: 'UNPAID' },
    );
    isFirstTransition = previous !== null;
  }

  // Only on the first transition, so repeat IPNs never re-send the SMS or
  // remove items the customer added again later
  if (isFirstTransition && finalStatus === 'PAID') {
    await CartService.removeOrderedItemsFromCart(
      order.user,
      order.items.map(item => item.product),
    );

    void sendOrderStatusSms(
      normalizePhone(order.customer.phone) ?? order.customer.phone,
      'PAID',
      order.orderId,
      order.total,
    );
  } else if (isFirstTransition && notifyFailure) {
    void sendOrderStatusSms(
      normalizePhone(order.customer.phone) ?? order.customer.phone,
      'PAYMENT_FAILED',
      order.orderId,
    );
  }

  if (isFirstTransition && finalStatus === 'PAID') {
    const recipientEmail = await resolveOrderNotificationEmail(order);

    if (recipientEmail) {
      await sendOrderConfirmationEmail({
        email: recipientEmail,
        customerName: order.customer.name,
        orderId: order.orderId,
        paymentMethod: 'PORTPOS',
        confirmationKind: 'payment',
        items: order.items.map((item) => ({
          title: item.title,
          sku: item.sku,
          quantity: item.quantity,
          lineTotal: item.lineTotal,
        })),
        subtotal: order.subtotal,
        discount: order.discount,
        delivery: order.delivery,
        total: order.total,
        city: order.customer.city,
        address: order.customer.address,
      }).catch((error) => {
        // eslint-disable-next-line no-console
        console.error(
          'Failed to send PortPOS order confirmation email:',
          error,
        );
      });
    }
  }

  return {
    orderId: order.orderId,
    invoiceId:
      getInvoiceIdFromPayload(payload) ||
      payment?.invoiceId ||
      order.invoiceId ||
      '',
    paymentStatus: finalStatus,
    orderStatus,
  };
};

// Older orders can have an invoice without a payment record
const createMissingPayment = async (
  order: PortPosOrderLean,
  invoiceId: string,
) =>
  (await Payment.findOneAndUpdate(
    { invoiceId },
    {
      $setOnInsert: {
        ...buildPaymentRecordPayload(
          order,
          order.transactionId || `PORTPOS-${order.orderId}`,
        ),
        invoiceId,
      },
    },
    { upsert: true, returnDocument: 'after', runValidators: true },
  ).lean()) as PaymentRecordLike;

type SettledStatus = ReturnType<typeof resolveInvoiceStatus>;

/**
 * Asks PortPos for the real state of an invoice and applies it to its order.
 * Everything is checked against our own order, never against the caller's input.
 */
const settleInvoice = async (
  order: PortPosOrderLean,
  payment: PaymentRecordLike,
  payload: GatewayPayload = {},
  notifyFailure = true,
): Promise<SettledStatus> => {
  const invoiceId = payment.invoiceId ?? '';
  const response = await PortPosService.verifyInvoice(invoiceId);
  const reference = String(response.data?.reference ?? '');
  const currency = String(response.data?.order?.currency ?? '').toUpperCase();
  const status = resolveInvoiceStatus(
    response.data?.order?.status,
    response.data?.billing?.gateway?.status,
  );

  if (reference && reference !== order.orderId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'PortPOS order reference mismatch detected.',
    );
  }

  if (currency && currency !== 'BDT') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'PortPOS currency mismatch detected.',
    );
  }

  if (status === 'UNKNOWN') {
    // eslint-disable-next-line no-console
    console.warn(
      `[PortPos] invoice ${invoiceId} has an unknown status:`,
      response.data?.order?.status,
      response.data?.billing?.gateway?.status,
    );
  }

  if (status === 'PENDING' || status === 'UNKNOWN') {
    return status;
  }

  if (
    status === 'PAID' &&
    !isSameAmount(
      normalizeAmount(response.data?.order?.amount),
      getOrderAmount(order),
    )
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'PortPOS amount mismatch detected.',
    );
  }

  await finalizePaymentFromGateway(
    order,
    payment,
    { ...payload, invoice_id: invoiceId, reference: order.orderId, status },
    response as Record<string, unknown>,
    status,
    notifyFailure,
  );

  return status;
};

const isSettled = (order: PortPosOrderLean) =>
  ['PAID', 'REFUNDED'].includes(order.paymentStatus);

// 3. handlePortPosIpn
const handlePortPosIpn = async (payload: GatewayPayload) => {
  requirePortPosConfig();

  const invoiceId = getInvoiceIdFromPayload(payload);
  const reference = getReferenceFromPayload(payload);

  if (!invoiceId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid PortPOS IPN payload.');
  }

  // The invoice decides which order this is. The reference in the payload is
  // caller input and is only allowed to agree with it.
  const payment = (await Payment.findOne({
    invoiceId,
  }).lean()) as PaymentRecordLike | null;
  const order = (await OrderModel.findOne(
    payment ? { _id: payment.order } : { invoiceId },
  ).lean()) as PortPosOrderLean | null;

  if (!order) {
    throw new AppError(httpStatus.NOT_FOUND, 'Order not found!');
  }

  if (reference && reference !== order.orderId && reference !== invoiceId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'PortPOS order reference mismatch detected.',
    );
  }

  if (!isSettled(order)) {
    await settleInvoice(
      order,
      payment ?? (await createMissingPayment(order, invoiceId)),
      payload,
    );
  }

  const fresh = await OrderModel.findById(order._id).lean();

  return {
    orderId: order.orderId,
    invoiceId,
    paymentStatus: fresh?.paymentStatus ?? order.paymentStatus,
    orderStatus: fresh?.status ?? order.status,
  };
};

// 4. verifyPortPosPayment
const verifyPortPosPayment = async (user: IUser, orderId: string) => {
  requirePortPosConfig();

  const order = (await OrderModel.findOne({
    orderId,
    user: user._id,
  }).lean()) as PortPosOrderLean | null;

  if (!order) {
    throw new AppError(httpStatus.NOT_FOUND, 'Order not found!');
  }

  const invoiceId = order.invoiceId;

  if (!invoiceId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'PortPOS invoice not found for this order.',
    );
  }

  // A paid or refunded order is final: reloading the page must not change it
  const verifiedStatus = isSettled(order)
    ? order.paymentStatus
    : await settleInvoice(
        order,
        ((await Payment.findOne({
          invoiceId,
        }).lean()) as PaymentRecordLike | null) ??
          (await createMissingPayment(order, invoiceId)),
      );

  const freshOrder = await OrderModel.findOne({ orderId }).lean();

  return {
    orderId: order.orderId,
    invoiceId,
    paymentStatus: freshOrder?.paymentStatus ?? order.paymentStatus,
    orderStatus: freshOrder?.status ?? order.status,
    total: freshOrder?.total ?? order.total,
    verifiedStatus,
  };
};

// Orders hold stock while they wait for payment. Invoices expire after 60
// minutes, so by now an unpaid order will not be paid through its invoice.
const UNPAID_ORDER_TTL_MS = 90 * 60 * 1000;

/** Cron: cancels abandoned PortPOS orders and returns their stock. */
const expireUnpaidOrders = async () => {
  if (!config.portpos.app_key || !config.portpos.secret_key) return 0;

  const orders = (await OrderModel.find({
    paymentMethod: 'PORTPOS',
    status: 'PENDING_PAYMENT',
    paymentStatus: 'UNPAID',
    updatedAt: { $lte: new Date(Date.now() - UNPAID_ORDER_TTL_MS) },
    // Only orders created since stock is tracked per order; older ones are
    // left for staff to decide.
    reservedStock: { $exists: true },
  })
    .sort({ updatedAt: 1 })
    .limit(100)
    .lean()) as PortPosOrderLean[];

  let expired = 0;

  for (const order of orders) {
    try {
      const payment = order.invoiceId
        ? ((await Payment.findOne({
            invoiceId: order.invoiceId,
          }).lean()) as PaymentRecordLike | null)
        : null;

      // Ask the gateway first: the payment may have succeeded without an IPN.
      // If it cannot answer, this throws and the order is retried next run.
      const status = payment
        ? await settleInvoice(order, payment, {}, false)
        : 'PENDING';

      // Never cancel an order whose payment state is not clear
      if (status === 'PAID' || status === 'UNKNOWN') continue;

      if (status === 'PENDING') {
        await OrderStock.cancelOrder(
          order.orderId,
          { paymentStatus: 'CANCELLED' },
          { status: 'PENDING_PAYMENT', paymentStatus: 'UNPAID' },
        );
      }
      expired += 1;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(`Could not expire order ${order.orderId}:`, error);
    }
  }

  return expired;
};

// 5. refundPayment
const refundPayment = async (orderId: string, amount?: number) => {
  requirePortPosConfig();

  const order = (await OrderModel.findOne({
    orderId,
  }).lean()) as PortPosOrderLean | null;
  if (!order) {
    throw new AppError(httpStatus.NOT_FOUND, 'Order not found!');
  }

  const payment = (await Payment.findOne({
    order: order._id,
    status: 'PAID',
  })
    .sort({ createdAt: -1 })
    .lean()) as PaymentRecordLike | null;
  if (!payment?.invoiceId || order.paymentStatus !== 'PAID') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Only a paid PortPOS order can be refunded.',
    );
  }

  const alreadyRefunded = payment.refundedAmount ?? 0;
  const remaining = getOrderAmount(order) - alreadyRefunded;
  const refundAmount = amount === undefined ? remaining : Number(amount);

  if (
    !Number.isFinite(refundAmount) ||
    refundAmount <= 0 ||
    refundAmount - remaining >= 0.01
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Refund amount must be between 0 and ${remaining}.`,
    );
  }

  const refundResponse = await PortPosService.refundPayment(
    payment.invoiceId,
    refundAmount,
  );
  const isFullRefund = isSameAmount(refundAmount, remaining);

  await Payment.findByIdAndUpdate(payment._id, {
    $set: {
      ...(isFullRefund ? { status: 'REFUNDED' } : {}),
      gatewayPayload: refundResponse as Record<string, unknown>,
    },
    $inc: { refundedAmount: refundAmount },
  });

  // After a partial refund the order stays paid and is still delivered
  if (isFullRefund) {
    await OrderService.updateOrderPaymentIntoDB(order.orderId, {
      paymentStatus: 'REFUNDED',
    });
    await OrderStock.cancelOrder(order.orderId);
  }

  return refundResponse;
};

// 6. getMyPaymentsFromDB
const getMyPaymentsFromDB = async (
  user: IUser,
  query: Record<string, unknown> = {},
) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 50;
  const skip = (page - 1) * limit;

  const [data, total] = await Promise.all([
    Payment.find({ user: user._id })
      .populate(
        'order',
        'orderId total totalAmount payableAmount status paymentStatus paymentGateway invoiceId transactionId',
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Payment.countDocuments({ user: user._id }),
  ]);

  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

// 7. getAllPaymentsForAdminFromDB
const getAllPaymentsForAdminFromDB = async (query: Record<string, unknown>) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 50;
  const skip = (page - 1) * limit;

  const [data, total, summary] = await Promise.all([
    Payment.find({})
      .populate('user', 'name email phone role')
      .populate(
        'order',
        'orderId total totalAmount payableAmount status paymentStatus paymentGateway invoiceId transactionId',
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Payment.countDocuments(),
    Payment.aggregate([
      { $group: { _id: null, totalAmount: { $sum: '$amount' } } },
    ]),
  ]);

  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
    summary: {
      totalAmount: summary[0]?.totalAmount || 0,
    },
  };
};

export const PaymentService = {
  initiatePortPosPayment,
  handlePortPosIpn,
  verifyPortPosPayment,
  expireUnpaidOrders,
  refundPayment,
  getMyPaymentsFromDB,
  getAllPaymentsForAdminFromDB,
};
