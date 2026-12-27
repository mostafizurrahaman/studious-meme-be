import { Types } from 'mongoose';
import config from '../../config';
import { BrandModel } from '../Brand/brand.model';
import { CategoryModel } from '../Category/category.model';
import { ProductModel } from '../Product/product.model';
import type { ILazychatProduct } from './lazychat.interface';
import {
  toLazychatProduct,
  type TLazychatSourceProduct,
} from './lazychat.mapper';

/** Maps products in bulk with only two extra queries (brands, categories). */
const mapProducts = async (
  products: TLazychatSourceProduct[],
): Promise<ILazychatProduct[]> => {
  const brandIds = [...new Set(products.map(p => String(p.brand)))];
  const categoryIds = [...new Set(products.map(p => String(p.category)))];

  const [brands, categories] = await Promise.all([
    BrandModel.find({ _id: { $in: brandIds } })
      .select('isActive')
      .lean(),
    CategoryModel.find({ _id: { $in: categoryIds } })
      .select('slug isActive subCategories.slug subCategories.isActive')
      .lean(),
  ]);

  const brandMap = new Map(brands.map(b => [String(b._id), b]));
  const categoryMap = new Map(categories.map(c => [String(c._id), c]));
  const siteUrl = config.lazychat.site_url;

  return products.map(product => {
    const brand = brandMap.get(String(product.brand));
    const category = categoryMap.get(String(product.category));
    const sub = category?.subCategories?.find(
      s => s.slug === product.subCategorySlug,
    );

    return toLazychatProduct(product, {
      siteUrl,
      categorySlug: category?.slug,
      // a missing brand/category/sub-category hides the product on the storefront too
      brandActive: brand ? brand.isActive !== false : false,
      categoryActive: category ? category.isActive !== false : false,
      subCategoryActive: product.subCategorySlug
        ? sub
          ? sub.isActive !== false
          : false
        : true,
    });
  });
};

// GET /lazychat/products
const getProductsPage = async (page: number, perPage: number) => {
  const filter = { isDeleted: { $ne: true } };

  const [docs, total] = await Promise.all([
    ProductModel.find(filter)
      // oldest first: products created during paging land on the last page
      .sort({ createdAt: 1, _id: 1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean(),
    ProductModel.countDocuments(filter),
  ]);

  return {
    metadata: { total, page, per_page: perPage },
    products: await mapProducts(docs as unknown as TLazychatSourceProduct[]),
  };
};

// Used by live updates. Returns null when the product no longer exists.
const getProductById = async (
  id: string,
): Promise<ILazychatProduct | null> => {
  if (!Types.ObjectId.isValid(id)) return null;

  const doc = await ProductModel.findOne({
    _id: id,
    isDeleted: { $ne: true },
  }).lean();

  if (!doc) return null;

  const [mapped] = await mapProducts([doc as unknown as TLazychatSourceProduct]);
  return mapped;
};

export const LazychatService = { getProductsPage, getProductById };
