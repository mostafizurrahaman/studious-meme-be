import type { IProduct } from '../Product/product.interface';
import type { ILazychatProduct } from './lazychat.interface';

export type TLazychatSourceProduct = IProduct & { _id: { toString(): string } };

export type TLazychatMapContext = {
  siteUrl: string;
  /** Active flags of the related documents; missing = treated as active. */
  brandActive?: boolean;
  categoryActive?: boolean;
  subCategoryActive?: boolean;
  /** Real category slug (products only store the category name). */
  categorySlug?: string;
  now?: Date;
};

const SUMMARY_MAX_LENGTH = 200;
const MAX_IMAGES = 5;

const toUtcIso = (value: Date | string | undefined, fallback: Date) => {
  const date = value ? new Date(value) : fallback;
  return (Number.isNaN(date.getTime()) ? fallback : date).toISOString();
};

const toSummary = (value: string | undefined) => {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > SUMMARY_MAX_LENGTH
    ? `${text.slice(0, SUMMARY_MAX_LENGTH - 1).trimEnd()}…`
    : text;
};

/**
 * Maps a Malamal product to the Lazychat product format.
 * Pure function: no DB access, easy to unit test.
 */
export const toLazychatProduct = (
  product: TLazychatSourceProduct,
  context: TLazychatMapContext,
): ILazychatProduct => {
  const now = context.now ?? new Date();
  const id = product._id.toString();

  const published =
    product.isActive === true &&
    product.isDeleted !== true &&
    context.brandActive !== false &&
    context.categoryActive !== false &&
    context.subCategoryActive !== false;

  // stock: null/undefined = unlimited
  const hasStockLimit =
    typeof product.stock === 'number' && Number.isFinite(product.stock);
  const stock = hasStockLimit ? (product.stock as number) : null;
  const inStock = stock === null || stock > 0;

  const categories: ILazychatProduct['categories'] = [
    {
      id: String(product.category),
      title: product.categoryName,
      slug: context.categorySlug ?? '',
    },
  ];

  if (product.subCategorySlug) {
    categories.push({
      // sub-categories have no ObjectId: the slug is their stable id
      id: product.subCategorySlug,
      title: product.subCategoryName ?? product.subCategorySlug,
      slug: product.subCategorySlug,
    });
  }

  return {
    id,
    title: product.title,
    slug: product.slug,
    url: `${context.siteUrl.replace(/\/$/, '')}/product/${product.slug}`,
    description: product.description ?? '',
    summary: toSummary(product.features),
    published,
    is_draft: false,
    featured: Boolean(product.isFeatured),
    purchasable: published && inStock,
    sku: product.sku,
    brand: product.brandName ?? '',
    weight: String(product.weightKg ?? ''),
    tags: [],
    note: product.badge ?? '',
    categories,
    images: (product.images ?? []).slice(0, MAX_IMAGES).map(url => ({ url })),
    attributes: [],
    pricing: { regular_price: String(product.price), sale_prices: [] },
    inventory: {
      stock_status: inStock,
      stocks:
        stock === null
          ? []
          : [
              {
                quantity: stock,
                date: now.toISOString().slice(0, 10),
                note: '',
              },
            ],
    },
    variations: [],
    created_at: toUtcIso(product.createdAt, now),
    updated_at: toUtcIso(product.updatedAt, now),
  };
};
