import { z } from 'zod';
import { DEFAULT_PER_PAGE, MAX_PER_PAGE } from './lazychat.constant';

export const productsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).catch(1).default(1),
  per_page: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PER_PAGE)
    .catch(DEFAULT_PER_PAGE)
    .default(DEFAULT_PER_PAGE),
});
