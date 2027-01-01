// Needs a throwaway MongoDB: TEST_MONGO_URL=mongodb://127.0.0.1:27099/test npx vitest run order.stock.db
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils', async () => ({
  AppError: (await import('../../utils/AppError')).default,
  sendOrderConfirmationEmail: vi.fn(async () => undefined),
  sendOrderStatusSms: vi.fn(async () => undefined),
}));
vi.mock('../Lazychat/lazychat.sync', () => ({
  notifyProductChanged: vi.fn(),
  notifyProductChangedBySku: vi.fn(),
}));
vi.mock('../Tracking/tracking.service', () => ({
  TrackingService: { trackPurchase: vi.fn(async () => undefined) },
}));
vi.mock('../Payment/portpos.service', () => ({
  PortPosService: {
    createInvoice: vi.fn(),
    verifyInvoice: vi.fn(),
    refundPayment: vi.fn(async () => ({ result: 'success' })),
  },
}));
vi.mock('../../config', () => ({
  default: {
    portpos: { app_key: 'k', secret_key: 's' },
    urls: { backend_public: 'http://b', frontend_app: 'http://f' },
    lazychat: {},
    jwt: {},
  },
}));

import '../Brand/brand.model';
import '../Category/category.model';
import { sendOrderStatusSms } from '../../utils';
import { Payment } from '../Payment/payment.model';
import { PaymentService } from '../Payment/payment.service';
import { PortPosService } from '../Payment/portpos.service';
import { ProductModel } from '../Product/product.model';
import type { IUser } from '../User/user.interface';
import { OrderModel } from './order.model';
import { OrderService } from './order.service';

const url = process.env.TEST_MONGO_URL;
const user = { _id: new Types.ObjectId(), email: 'a@example.com' } as IUser;
const brand = new Types.ObjectId();
let invoiceNo = 0;

const addProduct = async (sku: string, stock: number | null) => {
  await ProductModel.collection.insertOne({
    sku,
    slug: sku,
    title: sku,
    price: 2000,
    stock,
    images: [],
    brand,
    category: brand,
    isActive: true,
    isDeleted: false,
    weightKg: 1,
  });
};
const stockOf = async (sku: string) =>
  (await ProductModel.findOne({ sku }).lean())?.stock;
const orderOf = async (orderId: string) =>
  (await OrderModel.findOne({ orderId }).lean())!;

const placeOrder = (
  paymentMethod: 'PORTPOS' | 'CASH_ON_DELIVERY',
  skus = ['A'],
) =>
  OrderService.createOrderIntoDB(user, {
    items: skus.map((sku) => ({ sku, quantity: 2 })),
    customer: {
      name: 'Test',
      phone: '01700000000',
      address: 'Road 1',
      city: 'Dhaka',
    },
    paymentMethod,
  });

const gatewaySays = (
  status: string,
  over: { amount?: number; reference?: string; gateway?: string } = {},
) =>
  vi.mocked(PortPosService.verifyInvoice).mockImplementation(async (id) => {
    const order = await OrderModel.findOne({
      _id: (await Payment.findOne({ invoiceId: id }).lean())!.order,
    }).lean();
    return {
      data: {
        reference: over.reference ?? order!.orderId,
        order: { amount: over.amount ?? order!.total, currency: 'BDT', status },
        billing: { gateway: { status: over.gateway } },
      },
    };
  });
const paid = () => gatewaySays('ACCEPTED', { gateway: 'APPROVED' });

const placeOnlineOrder = async () => {
  const { orderId } = await placeOrder('PORTPOS');
  const { invoiceId } = await PaymentService.initiatePortPosPayment(user, orderId);
  return { orderId, invoiceId };
};

const makeOld = (orderId: string) =>
  OrderModel.collection.updateOne(
    { orderId },
    { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } },
  );

describe.skipIf(!url)('order stock and payment (real MongoDB)', () => {
  beforeAll(async () => {
    if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url!)) {
      throw new Error('TEST_MONGO_URL must point to a local database');
    }
    await mongoose.connect(url!);
    // The schemas define invoiceId's index twice, which init() reports
    await Promise.allSettled([OrderModel.init(), Payment.init()]);
  });
  afterAll(() => mongoose.disconnect());

  beforeEach(async () => {
    await Promise.all([
      ProductModel.deleteMany({}),
      OrderModel.deleteMany({}),
      Payment.deleteMany({}),
    ]);
    vi.clearAllMocks();
    vi.mocked(PortPosService.createInvoice).mockImplementation(async () => ({
      invoiceId: `INV${++invoiceNo}`,
      paymentUrl: 'http://pay',
      reference: '',
      rawResponse: {},
      redirectUrls: { success: '', fail: '', cancel: '' },
    }));
    await addProduct('A', 5);
    await addProduct('N', null);
  });

  it('returns stock once when staff cancel, and leaves untracked stock alone', async () => {
    const { orderId } = await placeOrder('CASH_ON_DELIVERY', ['A', 'N']);
    expect(await stockOf('A')).toBe(3);

    await Promise.allSettled([
      OrderService.updateOrderStatusIntoDB(orderId, 'CANCELLED'),
      OrderService.updateOrderStatusIntoDB(orderId, 'CANCELLED'),
    ]);
    expect(await stockOf('A')).toBe(5);
    expect(await stockOf('N')).toBeNull();
    await expect(
      OrderService.updateOrderStatusIntoDB(orderId, 'PLACED'),
    ).rejects.toThrow('cannot be changed');
  });

  it('returns stock for an order created before reservedStock existed', async () => {
    const { orderId } = await placeOrder('CASH_ON_DELIVERY', ['A', 'N']);
    await OrderModel.collection.updateOne(
      { orderId },
      { $unset: { reservedStock: 1 } },
    );
    await OrderService.updateOrderStatusIntoDB(orderId, 'CANCELLED');
    expect(await stockOf('A')).toBe(5);
    expect(await stockOf('N')).toBeNull();
  });

  it('marks a paid order once, even for repeated notifications', async () => {
    const { orderId, invoiceId } = await placeOnlineOrder();
    paid();
    await Promise.all([
      PaymentService.handlePortPosIpn({ invoice: invoiceId }),
      PaymentService.handlePortPosIpn({ invoice: invoiceId }),
    ]);
    await PaymentService.verifyPortPosPayment(user, orderId);
    expect(await orderOf(orderId)).toMatchObject({
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
    });
    expect(await stockOf('A')).toBe(3);
    expect(sendOrderStatusSms).toHaveBeenCalledTimes(1);
  });

  it('rejects an invoice used for another order or with another amount', async () => {
    const first = await placeOnlineOrder();
    const second = await placeOnlineOrder();
    paid();
    await expect(
      PaymentService.handlePortPosIpn({
        invoice: first.invoiceId,
        reference: second.orderId,
      }),
    ).rejects.toThrow('reference mismatch');
    gatewaySays('ACCEPTED', { gateway: 'APPROVED', amount: 10 });
    await expect(
      PaymentService.handlePortPosIpn({ invoice: second.invoiceId }),
    ).rejects.toThrow('amount mismatch');
    expect((await orderOf(second.orderId)).paymentStatus).toBe('UNPAID');
  });

  it('returns stock on failure and takes it again when the customer retries', async () => {
    const { orderId, invoiceId } = await placeOnlineOrder();
    gatewaySays('REJECTED');
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });
    expect(await stockOf('A')).toBe(5);
    expect((await orderOf(orderId)).status).toBe('CANCELLED');

    const retry = await PaymentService.initiatePortPosPayment(user, orderId);
    expect(retry.invoiceId).not.toBe(invoiceId);
    expect(await stockOf('A')).toBe(3);

    // A late failure of the first invoice must not cancel the new attempt
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });
    expect((await orderOf(orderId)).status).toBe('PENDING_PAYMENT');

    paid();
    await PaymentService.handlePortPosIpn({ invoice: retry.invoiceId });
    expect((await orderOf(orderId)).status).toBe('CONFIRMED');
    expect(await stockOf('A')).toBe(3);
  });

  it('refuses a retry when the product sold out meanwhile', async () => {
    const { orderId, invoiceId } = await placeOnlineOrder();
    gatewaySays('REJECTED');
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });
    await ProductModel.updateOne({ sku: 'A' }, { stock: 1 });
    await expect(
      PaymentService.initiatePortPosPayment(user, orderId),
    ).rejects.toThrow('no longer in stock');
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
    expect(await stockOf('A')).toBe(1);
  });

  it('does not reopen an order that staff cancelled', async () => {
    const { orderId } = await placeOnlineOrder();
    gatewaySays('PENDING');
    await OrderService.updateOrderStatusIntoDB(orderId, 'CANCELLED');
    await expect(
      PaymentService.initiatePortPosPayment(user, orderId),
    ).rejects.toThrow('no longer be paid');
  });

  it('returns stock when the gateway cannot create an invoice', async () => {
    const { orderId } = await placeOrder('PORTPOS');
    vi.mocked(PortPosService.createInvoice).mockRejectedValueOnce(
      new Error('down'),
    );
    await expect(
      PaymentService.initiatePortPosPayment(user, orderId),
    ).rejects.toThrow('down');
    expect(await stockOf('A')).toBe(5);
  });

  it('expires abandoned orders, but not paid, unclear, recent or older-style ones', async () => {
    const recent = await placeOnlineOrder();
    gatewaySays('PENDING');
    expect(await PaymentService.expireUnpaidOrders()).toBe(0);

    await makeOld(recent.orderId);
    gatewaySays('WEIRD');
    expect(await PaymentService.expireUnpaidOrders()).toBe(0);

    vi.mocked(PortPosService.verifyInvoice).mockRejectedValueOnce(
      new Error('down'),
    );
    expect(await PaymentService.expireUnpaidOrders()).toBe(0);
    expect(await stockOf('A')).toBe(3);

    gatewaySays('PENDING');
    expect(await PaymentService.expireUnpaidOrders()).toBe(1);
    expect(await stockOf('A')).toBe(5);

    const late = await placeOnlineOrder();
    await makeOld(late.orderId);
    paid();
    expect(await PaymentService.expireUnpaidOrders()).toBe(0);
    expect((await orderOf(late.orderId)).status).toBe('CONFIRMED');

    await OrderModel.collection.updateOne(
      { orderId: late.orderId },
      {
        $set: { status: 'PENDING_PAYMENT', paymentStatus: 'UNPAID' },
        $unset: { reservedStock: 1 },
      },
    );
    await makeOld(late.orderId);
    gatewaySays('PENDING');
    expect(await PaymentService.expireUnpaidOrders()).toBe(0);
  });

  it('confirms a payment that arrives after expiry', async () => {
    const { orderId, invoiceId } = await placeOnlineOrder();
    await makeOld(orderId);
    gatewaySays('PENDING');
    await PaymentService.expireUnpaidOrders();
    await ProductModel.updateOne({ sku: 'A' }, { stock: 1 });
    paid();
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });
    expect((await orderOf(orderId)).status).toBe('CONFIRMED');
    expect(await stockOf('A')).toBe(0);
  });

  it('keeps an order active after a partial refund and cancels on a full one', async () => {
    const { orderId, invoiceId } = await placeOnlineOrder();
    await expect(PaymentService.refundPayment(orderId)).rejects.toThrow(
      'Only a paid',
    );
    paid();
    await PaymentService.handlePortPosIpn({ invoice: invoiceId });

    await PaymentService.refundPayment(orderId, 100);
    expect(await orderOf(orderId)).toMatchObject({
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
    });
    await expect(PaymentService.refundPayment(orderId, 99999)).rejects.toThrow(
      'Refund amount',
    );
    await expect(PaymentService.refundPayment(orderId, -5)).rejects.toThrow(
      'Refund amount',
    );

    await PaymentService.refundPayment(orderId);
    expect(await orderOf(orderId)).toMatchObject({
      paymentStatus: 'REFUNDED',
      status: 'CANCELLED',
    });
    expect(await stockOf('A')).toBe(5);

    await PaymentService.verifyPortPosPayment(user, orderId);
    expect((await orderOf(orderId)).paymentStatus).toBe('REFUNDED');
  });
});
