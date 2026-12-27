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

const idSchema = z.union([z.string().trim().min(1), z.number()]);

export const lazychatOrderSchema = z.object({
  id: idSchema,
  deliveryCharge: z.union([z.string(), z.number()]).optional(),
  contact: z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters long!'),
    phone: z.string().trim().min(6, 'Phone must be at least 6 characters long!'),
    address: z
      .string()
      .trim()
      .min(5, 'Address must be at least 5 characters long!'),
  }),
  total_price: z.coerce.number().optional(),
  note: z.string().optional(),
  payment_method: z.string().trim().min(1),
  payment_status: z.string().optional(),
  line_items: z
    .array(
      z.object({
        product_id: idSchema.optional(),
        sku: z.string().trim().min(1, 'SKU is required!'),
        variation_id: idSchema.optional(),
        name: z.string().optional(),
        price: z.coerce.number().optional(),
        quantity: z.coerce.number().int().positive('Quantity must be at least 1!'),
        image: z.string().optional(),
      }),
    )
    .min(1, 'At least one line item is required!'),
});

export type TLazychatOrderPayload = z.infer<typeof lazychatOrderSchema>;
