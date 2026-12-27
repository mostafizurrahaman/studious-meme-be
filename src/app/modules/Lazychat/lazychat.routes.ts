import { Router } from 'express';
import config from '../../config';
import { requireBearerKey } from './lazychat.auth';
import { LazychatController } from './lazychat.controller';

const router = Router();

// Lazychat -> us: product list (Bearer key; also called with X-LazyChat-Domain: lazychat.io)
router.get(
  '/products',
  requireBearerKey(() => config.lazychat.products_api_key),
  LazychatController.getProducts,
);

export const LazychatRoutes = router;
