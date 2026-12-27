import { asyncHandler } from '../../utils';
import { LazychatService } from './lazychat.service';
import { LazychatOrderService } from './lazychat.order';
import {
  lazychatOrderSchema,
  productsQuerySchema,
} from './lazychat.validation';

// GET /lazychat/products
// Lazychat expects the raw { metadata, products } body (no success envelope).
const getProducts = asyncHandler(async (req, res) => {
  const { page, per_page } = productsQuerySchema.parse(req.query);
  const result = await LazychatService.getProductsPage(page, per_page);

  res.status(200).json(result);
});

// POST /lazychat/orders
// Any non-2xx answer is counted as a failed order by Lazychat.
const createOrder = asyncHandler(async (req, res) => {
  const payload = lazychatOrderSchema.parse(req.body);
  const { created, order } = await LazychatOrderService.createOrder(payload);

  res.status(created ? 201 : 200).json({
    success: true,
    message: created ? 'Order created successfully!' : 'Order already exists.',
    data: order,
  });
});

export const LazychatController = { getProducts, createOrder };
