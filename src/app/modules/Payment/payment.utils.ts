/** Money equality that tolerates float noise and "1130.00" vs 1130. */
export const isSameAmount = (a: number, b: number) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.01;

const PAID = ['PAID', 'SUCCESS', 'VALID', 'VALIDATED', 'COMPLETED'];
const FAILED = [
  'FAILED',
  'FAIL',
  'REJECTED',
  'DECLINED',
  'CANCELLED',
  'CANCELED',
  'VOID',
  'EXPIRED',
];

/**
 * What a PortPos invoice response means for us. The API docs show a paid
 * invoice as order.status ACCEPTED with billing.gateway.status APPROVED; they
 * give no full list of values, so anything else is reported as UNKNOWN and
 * never changes an order.
 */
export const resolveInvoiceStatus = (
  orderStatus?: unknown,
  gatewayStatus?: unknown,
): 'PAID' | 'FAILED' | 'PENDING' | 'UNKNOWN' => {
  const gateway = String(gatewayStatus ?? '').toUpperCase();
  const order = String(orderStatus ?? '').toUpperCase() || gateway;

  if (PAID.includes(order)) return 'PAID';
  if (order === 'ACCEPTED' && gateway === 'APPROVED') return 'PAID';
  if (FAILED.includes(order)) return 'FAILED';
  return !order || order === 'PENDING' ? 'PENDING' : 'UNKNOWN';
};

// PortPos invoices are created with validity: 60 (minutes)
const INVOICE_REUSE_MS = 50 * 60 * 1000;

export const isInvoiceReusable = (createdAt?: Date, now = Date.now()) =>
  Boolean(createdAt) && now - new Date(createdAt!).getTime() < INVOICE_REUSE_MS;
