import { Document, Types } from 'mongoose';
import type { TShippingZone } from './order.constants';

export type TPaymentMethod = 'CASH_ON_DELIVERY' | 'PORTPOS';
export type TPaymentMethodInput = TPaymentMethod | 'COD';
export type TPaymentGateway = 'CASH_ON_DELIVERY' | 'PORTPOS';
export type TPaymentStatus =
  | 'UNPAID'
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';
export type TOrderStatus =
  | 'PLACED'
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'SHIPPED'
  | 'DELIVERED'
  | 'CANCELLED';

export interface IOrderItemSnapshot {
  product: Types.ObjectId;
  title: string;
  slug: string;
  sku: string;
  image: string;
  brand: string;
  category: string;
  unitPrice: number;
  sellingUnit?: string;
  weightKg: number;
  isNoCOD: boolean;
  quantity: number;
  lineTotal: number;
}

export interface IOrderStockLine {
  product: Types.ObjectId;
  quantity: number;
}

export interface IOrderCustomerInfo {
  name: string;
  phone: string;
  email?: string;
  address: string;
  city: string;
  note?: string;
}

export interface IOrderTrackingData {
  gaClientId?: string;
  fbp?: string;
  fbc?: string;
  clientIp?: string;
  userAgent?: string;
  eventSourceUrl?: string;
}

export type TOrderSource = 'WEBSITE' | 'LAZYCHAT';

export interface IOrder extends Document {
  orderId: string;
  source?: TOrderSource;
  externalOrderId?: string;
  user: Types.ObjectId;
  items: IOrderItemSnapshot[];
  customer: IOrderCustomerInfo;
  subtotal: number;
  discount: number;
  delivery: number;
  shippingZone: TShippingZone;
  shippingCharge: number;
  totalWeightKg: number;
  codEligible: boolean;
  codReasons: string[];
  total: number;
  totalAmount: number;
  payableAmount: number;
  currency: string;
  couponCode?: string;
  paymentMethod: TPaymentMethod;
  paymentGateway?: TPaymentGateway;
  paymentStatus: TPaymentStatus;
  status: TOrderStatus;
  paymentId?: Types.ObjectId;
  invoiceId?: string;
  transactionId?: string;
  gatewayUrl?: string;
  trackingData?: IOrderTrackingData;
  purchaseTrackedAt?: Date;
  reservedStock?: IOrderStockLine[];
  stockReleasedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
