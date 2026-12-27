import { Router } from 'express';
import config from '../../config';
import { requireBearerKey } from './lazychat.auth';
import { LazychatController } from './lazychat.controller';

const router = Router();

// Lazychat -> us: product list (Bearer key; also called with X-LazyChat-Domain: lazychat.io)
router.get(
  '/products',
  requireBearerKey(() => [
    config.lazychat.products_api_key,
    config.lazychat.bootstrap_token,
  ]),
  LazychatController.getProducts,
);

// Lazychat -> us: order created by the Lazychat AI (Bearer order key)
router.post(
  '/orders',
  requireBearerKey(() => [config.lazychat.order_api_key]),
  LazychatController.createOrder,
);

export const LazychatRoutes = router;
