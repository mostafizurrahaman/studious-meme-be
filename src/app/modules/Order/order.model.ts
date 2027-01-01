import { Schema, model } from 'mongoose';
import {
  IOrder,
  IOrderCustomerInfo,
  IOrderItemSnapshot,
  IOrderStockLine,
  IOrderTrackingData,
} from './order.interface';
import { SHIPPING_ZONE } from './order.constants';

const orderItemSnapshotSchema = new Schema<IOrderItemSnapshot>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    title: { type: String, required: true },
    slug: { type: String, required: true },
    sku: { type: String, required: true },
    image: { type: String, default: '' },
    brand: { type: String, required: true },
    category: { type: String, required: true },
    unitPrice: { type: Number, required: true },
    sellingUnit: { type: String },
    weightKg: { type: Number, required: true, min: 0.01 },
    isNoCOD: { type: Boolean, required: true, default: false },
    quantity: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
  },
  { _id: false },
);

const orderCustomerSchema = new Schema<IOrderCustomerInfo>(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true },
    email: { type: String },
    address: { type: String, required: true },
    city: { type: String, required: true },
    note: { type: String },
  },
  { _id: false },
);

const orderTrackingSchema = new Schema<IOrderTrackingData>(
  {
    gaClientId: { type: String },
    fbp: { type: String },
    fbc: { type: String },
    clientIp: { type: String },
    userAgent: { type: String },
    eventSourceUrl: { type: String },
  },
  { _id: false },
);

const orderStockLineSchema = new Schema<IOrderStockLine>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    quantity: { type: Number, required: true },
  },
  { _id: false },
);

const orderSchema = new Schema<IOrder>(
  {
    orderId: { type: String, required: true, unique: true },
    // Orders created through an integration (e.g. Lazychat). Absent = placed on the website.
    source: { type: String, enum: ['WEBSITE', 'LAZYCHAT'] },
    externalOrderId: { type: String },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    items: { type: [orderItemSnapshotSchema], required: true },
    customer: { type: orderCustomerSchema, required: true },
    subtotal: { type: Number, required: true },
    discount: { type: Number, required: true, default: 0 },
    delivery: { type: Number, required: true, default: 0 },
    shippingZone: {
      type: String,
      enum: Object.values(SHIPPING_ZONE),
      required: true,
    },
    shippingCharge: { type: Number, required: true, default: 0 },
    totalWeightKg: { type: Number, required: true, default: 0, min: 0 },
    codEligible: { type: Boolean, required: true, default: false },
    codReasons: { type: [String], required: true, default: [] },
    total: { type: Number, required: true },
    totalAmount: { type: Number, required: true, default: 0 },
    payableAmount: { type: Number, required: true, default: 0 },
    currency: { type: String, required: true, default: 'BDT' },
    couponCode: { type: String },
    paymentMethod: {
      type: String,
      enum: ['CASH_ON_DELIVERY', 'PORTPOS'],
      required: true,
    },
    paymentGateway: {
      type: String,
      enum: ['CASH_ON_DELIVERY', 'PORTPOS'],
    },
    paymentStatus: {
      type: String,
      enum: [
        'UNPAID',
        'PENDING_PAYMENT',
        'PAID',
        'FAILED',
        'CANCELLED',
        'REFUNDED',
      ],
      required: true,
      default: 'UNPAID',
    },
    status: {
      type: String,
      enum: [
        'PLACED',
        'PENDING_PAYMENT',
        'CONFIRMED',
        'PROCESSING',
        'SHIPPED',
        'DELIVERED',
        'CANCELLED',
      ],
      required: true,
      default: 'PLACED',
    },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment' },
    invoiceId: { type: String, unique: true, sparse: true },
    transactionId: { type: String },
    gatewayUrl: { type: String },
    trackingData: { type: orderTrackingSchema },
    // Set atomically when the server-side Purchase event is claimed (fire once)
    purchaseTrackedAt: { type: Date },
    // Stock actually taken by this order (see order.stock.ts). Absent on older orders.
    reservedStock: { type: [orderStockLineSchema], default: undefined },
    stockReleasedAt: { type: Date },
  },
  { timestamps: true, versionKey: false },
);

orderSchema.index(
  { user: 1, createdAt: -1 },
  { name: 'order_user_createdAt_idx' },
);
orderSchema.index(
  { status: 1, createdAt: -1 },
  { name: 'order_status_createdAt_idx' },
);
// One order per external id (idempotent retries); only indexes orders that have one.
orderSchema.index(
  { source: 1, externalOrderId: 1 },
  {
    unique: true,
    partialFilterExpression: { externalOrderId: { $type: 'string' } },
    name: 'order_source_externalOrderId_idx',
  },
);
orderSchema.index(
  { invoiceId: 1 },
  { unique: true, sparse: true, name: 'order_invoiceId_idx' },
);

export const OrderModel = model<IOrder>('Order', orderSchema);
