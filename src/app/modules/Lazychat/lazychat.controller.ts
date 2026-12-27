import { asyncHandler } from '../../utils';
import { LazychatService } from './lazychat.service';
import { productsQuerySchema } from './lazychat.validation';

// GET /lazychat/products
// Lazychat expects the raw { metadata, products } body (no success envelope).
const getProducts = asyncHandler(async (req, res) => {
  const { page, per_page } = productsQuerySchema.parse(req.query);
  const result = await LazychatService.getProductsPage(page, per_page);

  res.status(200).json(result);
});

export const LazychatController = { getProducts };
