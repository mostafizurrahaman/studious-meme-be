import { describe, expect, it } from 'vitest';
import { isValidBearerKey } from './lazychat.auth';
import { toLazychatProduct, type TLazychatSourceProduct } from './lazychat.mapper';

const base = {
  _id: { toString: () => '69f60bff026d360bc1428e46' },
  title: 'High Pressure Car Washer',
  slug: 'high-pressure-car-washer',
  sku: '12862',
  images: ['https://media.example.com/a.jpg', 'https://media.example.com/b.jpg'],
  imageAlt: [],
  features: 'Daewoo   Spray Car Washer\n4KW',
  description: '<p>desc</p>',
  price: 125000,
  brand: '69f5dcdb2d242ed60b012d55',
  brandName: 'Winner',
  category: '69f5dcdb2d242ed60b012d34',
  categoryName: 'Cleaning Maintenance',
  subCategorySlug: 'industrial-heavy-wash-pumps-cars-trucks',
  subCategoryName: 'Industrial Heavy/Wash Pumps Cars Trucks',
  weightKg: 25,
  stock: null,
  rating: 5,
  isFeatured: true,
  isNoCOD: false,
  isActive: true,
  createdAt: new Date('2026-02-01T09:00:00Z'),
  updatedAt: new Date('2026-02-25T16:30:00Z'),
} as unknown as TLazychatSourceProduct;

const ctx = { siteUrl: 'https://malamal.com.bd/', categorySlug: 'cleaning-maintenance' };

describe('toLazychatProduct', () => {
  it('maps the basic fields', () => {
    const p = toLazychatProduct(base, ctx);
    expect(p.id).toBe('69f60bff026d360bc1428e46');
    expect(p.url).toBe('https://malamal.com.bd/product/high-pressure-car-washer');
    expect(p.summary).toBe('Daewoo Spray Car Washer 4KW');
    expect(p.pricing).toEqual({ regular_price: '125000', sale_prices: [] });
    expect(p.weight).toBe('25');
    expect(p.images).toHaveLength(2);
    expect(p.categories.map(c => c.slug)).toEqual([
      'cleaning-maintenance',
      'industrial-heavy-wash-pumps-cars-trucks',
    ]);
    expect(p.variations).toEqual([]);
  });

  it('sends UTC timestamps ending in Z', () => {
    const p = toLazychatProduct(base, ctx);
    expect(p.created_at.endsWith('Z')).toBe(true);
    expect(p.updated_at).toBe('2026-02-25T16:30:00.000Z');
  });

  it('treats stock null as unlimited and in stock', () => {
    const p = toLazychatProduct(base, ctx);
    expect(p.inventory).toEqual({ stock_status: true, stocks: [] });
    expect(p.purchasable).toBe(true);
  });

  it('reports a stock quantity and out of stock at 0', () => {
    const inStock = toLazychatProduct({ ...base, stock: 7 }, ctx);
    expect(inStock.inventory.stocks[0].quantity).toBe(7);
    expect(inStock.inventory.stock_status).toBe(true);

    const out = toLazychatProduct({ ...base, stock: 0 }, ctx);
    expect(out.inventory.stock_status).toBe(false);
    expect(out.purchasable).toBe(false);
    expect(out.published).toBe(true);
  });

  it('is unpublished when inactive, deleted, or a parent is inactive', () => {
    expect(toLazychatProduct({ ...base, isActive: false }, ctx).published).toBe(false);
    expect(toLazychatProduct({ ...base, isDeleted: true }, ctx).published).toBe(false);
    expect(toLazychatProduct(base, { ...ctx, brandActive: false }).published).toBe(false);
    expect(toLazychatProduct(base, { ...ctx, categoryActive: false }).purchasable).toBe(false);
    expect(toLazychatProduct(base, { ...ctx, subCategoryActive: false }).published).toBe(false);
  });

  it('caps images at 5 and tolerates a product without a sub-category', () => {
    const many = { ...base, images: Array.from({ length: 8 }, (_, i) => `https://x/${i}.jpg`), subCategorySlug: undefined } as unknown as TLazychatSourceProduct;
    const p = toLazychatProduct(many, ctx);
    expect(p.images).toHaveLength(5);
    expect(p.categories).toHaveLength(1);
  });
});

describe('isValidBearerKey', () => {
  it('accepts only the exact key', () => {
    expect(isValidBearerKey('Bearer secret-key', 'secret-key')).toBe(true);
    expect(isValidBearerKey('bearer secret-key', 'secret-key')).toBe(true);
    expect(isValidBearerKey('Bearer wrong', 'secret-key')).toBe(false);
    expect(isValidBearerKey('secret-key', 'secret-key')).toBe(false);
    expect(isValidBearerKey(undefined, 'secret-key')).toBe(false);
  });

  it('is disabled when no key is configured', () => {
    expect(isValidBearerKey('Bearer ', '')).toBe(false);
    expect(isValidBearerKey('Bearer anything', undefined)).toBe(false);
  });
});
