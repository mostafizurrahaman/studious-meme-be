/* eslint-disable @typescript-eslint/no-explicit-any */
import httpStatus from 'http-status';
import { AppError } from '../../utils';
import { deleteImageByUrl, R2_FOLDERS, sendImageToR2 } from '../../lib';
import { ProductModel } from './product.model';
import { IProduct } from './product.interface';
import { CategoryModel } from '../Category/category.model';
import { MulterFile } from '../../lib/upload';
import { BrandModel } from '../Brand/brand.model';
import { DEFAULT_SELLING_UNIT, normalizeSellingUnit } from './selling-unit';
import { TGetAllProductQueryType } from './product.validation';
import mongoose, { PipelineStage, Types } from 'mongoose';
import { toPositiveNumber } from '../../utils/toPositiveNumber';
import { isSlug } from '../../utils/isSlug';
import {
  notifyProductChanged,
  notifyProductDeleted,
} from '../Lazychat/lazychat.sync';

type ProductSort = Record<string, 1 | -1>;

const DEFAULT_PRODUCTS_LIMIT = 100;
const MAX_PRODUCT_IMAGES = 5;

const PRODUCT_SEARCH_FIELDS = [
  { path: 'title', weight: 10 },
  { path: 'features', weight: 9 },
  { path: 'brandName', weight: 8 },
  { path: 'categoryName', weight: 7 },
  { path: 'sku', weight: 6 },
  { path: 'badge', weight: 5 },
  { path: 'slug', weight: 4 },
  { path: 'description', weight: 3 },
  { path: 'subCategoryDescription', weight: 2 },
  { path: 'subCategorySlug', weight: 2 },
  { path: 'categorySlug', weight: 2 },
  { path: 'brandSlug', weight: 1 },
] as const;

export const buildProductSearchStage = (search: string) => ({
  $search: {
    index: 'products',
    compound: {
      should: PRODUCT_SEARCH_FIELDS.map(({ path, weight }) => ({
        text: {
          query: search,
          path,
          score: {
            boost: {
              value: weight,
            },
          },
        },
      })),
      minimumShouldMatch: 1,
    },
  },
});

const normalizeSlug = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/["'’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

const normalizeYouTubeVideoUrl = (value: unknown) => {
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

const YOUTUBE_VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;

const extractYouTubeVideoId = (value: string) => {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
    const pathname = url.pathname.replace(/\/+$/, '');

    if (hostname === 'youtu.be') {
      const id = pathname.split('/').filter(Boolean)[0] ?? '';
      return YOUTUBE_VIDEO_ID_PATTERN.test(id) ? id : undefined;
    }

    if (hostname === 'youtube.com' || hostname === 'm.youtube.com') {
      if (pathname === '/watch') {
        const id = url.searchParams.get('v') ?? '';
        return YOUTUBE_VIDEO_ID_PATTERN.test(id) ? id : undefined;
      }

      if (pathname.startsWith('/embed/')) {
        const id = pathname.split('/').filter(Boolean)[1] || '';
        return YOUTUBE_VIDEO_ID_PATTERN.test(id) ? id : undefined;
      }

      if (pathname.startsWith('/shorts/')) {
        const id = pathname.split('/').filter(Boolean)[1] || '';
        return YOUTUBE_VIDEO_ID_PATTERN.test(id) ? id : undefined;
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
};

const parsePositiveInteger = (value: unknown, fallback: number) => {
  const parsed = Number(value);

  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getString = (value: unknown) =>
  typeof value === 'string' ? value.trim() : '';

const csv = (value: unknown) =>
  getString(value)
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);

const pickFields = (value: unknown) => {
  const fields = csv(value)
    .filter(field => /^[a-zA-Z0-9_.-]+$/.test(field))
    .join(' ');

  return fields || undefined;
};

const pickSort = (value: unknown): ProductSort => {
  switch (getString(value)) {
    case 'price-asc':
      return { price: 1, createdAt: -1, _id: -1 };
    case 'price-desc':
      return { price: -1, createdAt: -1, _id: -1 };
    case 'oldest':
      return { createdAt: 1, _id: 1 };
    case 'latest':
    default:
      return { createdAt: -1, _id: -1 };
  }
};

const parseCustomPriceRange = (value: string) => {
  const match = value.match(/^(\d*)-(\d*)$/);
  if (!match) return null;

  const rawMin = match[1];
  const rawMax = match[2];

  if (!rawMin && !rawMax) return null;

  const parsedMin = rawMin ? Number(rawMin) : undefined;
  const parsedMax = rawMax ? Number(rawMax) : undefined;

  const min =
    typeof parsedMin === 'number' &&
    Number.isFinite(parsedMin) &&
    parsedMin >= 0
      ? parsedMin
      : undefined;
  const max =
    typeof parsedMax === 'number' &&
    Number.isFinite(parsedMax) &&
    parsedMax >= 0
      ? parsedMax
      : undefined;

  if (min === undefined && max === undefined) return null;

  if (min !== undefined && max !== undefined) {
    return min <= max ? { min, max } : { min: max, max: min };
  }

  return { min, max };
};

const buildProductFilters = async (query: Record<string, unknown>) => {
  const filter: Record<string, unknown> = {};
  const and: Record<string, unknown>[] = [];
  const includeInactive =
    query.includeInactive === 'true' || query.includeInactive === true;
  const searchTerm = getString(query.searchTerm);
  const categorySlug = getString(query.category || query.c);
  const subCategorySlug = getString(query.subCategorySlug || query.subCategory);
  const stock = getString(query.stock || query.s);
  const tag = getString(query.tag);
  const price = getString(query.price || query.p);
  const brandValues = csv(query.brand || query.b);
  const excludeSlug = getString(query.excludeSlug);

  filter.isActive = includeInactive ? undefined : true;
  if (filter.isActive === undefined) delete filter.isActive;
  filter.isDeleted = { $ne: true };

  if (searchTerm) {
    and.push({
      $or: ['title', 'sku', 'slug', 'badge', 'features', 'description'].map(
        field => ({
          [field]: { $regex: escapeRegExp(searchTerm), $options: 'i' },
        }),
      ),
    });
  }

  if (categorySlug) {
    const category = await CategoryModel.findOne({
      ...(includeInactive ? {} : { isActive: true }),
      $or: [
        { slug: categorySlug },
        { name: { $regex: `^${escapeRegExp(categorySlug)}$`, $options: 'i' } },
      ],
    })
      .select('_id')
      .lean();
    if (!category) {
      filter.category = null;
    } else {
      filter.category = category._id;
    }
  }

  if (subCategorySlug) {
    filter.subCategorySlug = subCategorySlug;
  }

  if (brandValues.length > 0) {
    const brands = await BrandModel.find({
      ...(includeInactive ? {} : { isActive: true }),
      $or: [
        { slug: { $in: brandValues } },
        { name: { $in: brandValues } },
        ...brandValues.map(value => ({
          name: { $regex: `^${escapeRegExp(value)}$`, $options: 'i' },
        })),
      ],
    })
      .select('_id')
      .lean();

    filter.brand = brands.length
      ? { $in: brands.map(brand => brand._id) }
      : null;
  }

  if (stock === 'in-stock') {
    and.push({
      $or: [
        { stock: { $gt: 0 } },
        { stock: { $exists: false } },
        { stock: null },
      ],
    });
  }

  if (price === 'under-10000') {
    filter.price = { $lt: 10000 };
  } else if (price === '10000-50000') {
    filter.price = { $gte: 10000, $lt: 50000 };
  } else if (price === '50000-plus') {
    filter.price = { $gte: 50000 };
  } else if (price) {
    const customRange = parseCustomPriceRange(price);

    if (customRange) {
      const rangeFilter: Record<string, number> = {};

      if (customRange.min !== undefined) {
        rangeFilter.$gte = customRange.min;
      }

      if (customRange.max !== undefined) {
        rangeFilter.$lte = customRange.max;
      }

      if (Object.keys(rangeFilter).length > 0) {
        filter.price = rangeFilter;
      }
    }
  }

  if (stock === 'featured' || tag === 'featured') {
    and.push({
      $or: [
        { isFeatured: true },
        { badge: { $regex: 'featured', $options: 'i' } },
      ],
    });
  }

  if (stock === 'sale' || tag === 'sale') {
    and.push({
      $or: [
        { oldPrice: { $exists: true, $ne: null } },
        { badge: { $regex: 'sale|%', $options: 'i' } },
      ],
    });
  }

  if (tag === 'latest') {
    and.push({
      $or: [{ badge: { $exists: false } }, { badge: { $not: /old/i } }],
    });
  }

  if (tag === 'industrial' || tag === 'home') {
    const pattern =
      tag === 'industrial'
        ? /tool|machine|industrial|welding|cutting/i
        : /home|fan|cleaning|cooler/i;
    if (!filter.category) {
      const categories = await CategoryModel.find({
        ...(includeInactive ? {} : { isActive: true }),
        name: pattern,
      })
        .select('_id')
        .lean();
      filter.category = { $in: categories.map(category => category._id) };
    }
  }

  if (!includeInactive) {
    const referenceFilters: Promise<unknown>[] = [];

    if (!('category' in filter)) {
      referenceFilters.push(
        CategoryModel.find({ isActive: true })
          .distinct('_id')
          .then(categoryIds => {
            filter.category = { $in: categoryIds };
          }),
      );
    }

    if (!('brand' in filter)) {
      referenceFilters.push(
        BrandModel.find({ isActive: true })
          .distinct('_id')
          .then(brandIds => {
            filter.brand = { $in: brandIds };
          }),
      );
    }

    await Promise.all(referenceFilters);
  }

  if (and.length > 0) {
    filter.$and = and;
  }

  if (excludeSlug) {
    filter.slug = { $ne: excludeSlug };
  }

  return filter;
};

// 1. createProductIntoDB
const createProductIntoDB = async (
  payload: Partial<IProduct>,
  imageFiles?: MulterFile[] | { [fieldname: string]: MulterFile[] },
) => {
  const files = Array.isArray(imageFiles)
    ? imageFiles
    : Object.values(imageFiles ?? {}).flat();
  const uploadedImages: string[] = [];

  try {
    for (const imageFile of files) {
      const { secure_url } = await sendImageToR2(imageFile, R2_FOLDERS.PRODUCT);
      uploadedImages.push(secure_url);
    }

    const images =
      uploadedImages.length > 0
        ? uploadedImages
        : Array.isArray(payload.images) && payload.images.length > 0
          ? payload.images
          : [];

    if (images.length > MAX_PRODUCT_IMAGES) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `You can upload up to ${MAX_PRODUCT_IMAGES} product images!`,
      );
    }

    // Resolve Brand name from database
    const brandDoc = await BrandModel.findById(payload.brand).lean();
    if (!brandDoc) {
      throw new AppError(httpStatus.NOT_FOUND, 'Brand not found!');
    }

    // Resolve Category name from database
    const categoryDoc = await CategoryModel.findById(payload.category).lean();
    if (!categoryDoc) {
      throw new AppError(httpStatus.NOT_FOUND, 'Category not found!');
    }

    // ?? Resolve the subCategory :
    const subCategoryDoc = categoryDoc.subCategories?.find(
      sub => sub.slug === payload.subCategorySlug,
    );

    if (!subCategoryDoc) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Subcategory not found inside this category.',
      );
    }

    const youtubeVideoUrl = normalizeYouTubeVideoUrl(payload.youtubeVideoUrl);
    const youtubeVideoId = youtubeVideoUrl
      ? extractYouTubeVideoId(youtubeVideoUrl)
      : undefined;
    const sellingUnit =
      normalizeSellingUnit(payload.sellingUnit) ?? DEFAULT_SELLING_UNIT;
    const createPayload: Record<string, unknown> = { ...payload, sellingUnit };

    const created = await ProductModel.create({
      ...createPayload,
      slug: normalizeSlug(String(payload.slug ?? payload.title ?? '')),
      images,
      sellingUnit,
      ...(youtubeVideoUrl ? { youtubeVideoUrl, youtubeVideoId } : {}),
      categoryName: categoryDoc.name,
      subCategoryName: subCategoryDoc.name,
      brandName: brandDoc.name,
    });

    notifyProductChanged(created._id);

    return created;
  } catch (error) {
    await Promise.all(uploadedImages.map(url => deleteImageByUrl(url)));

    throw error;
  }
};

// 2. getAllProductsFromDB
const getAllProductsFromDB = async (query: Record<string, unknown>) => {
  const page = parsePositiveInteger(query.page, 1);
  const limit = parsePositiveInteger(query.limit, DEFAULT_PRODUCTS_LIMIT);
  const skip = (page - 1) * limit;
  const filter = await buildProductFilters(query);
  const sort = pickSort(query.sort);
  const fields = pickFields(query.fields);

  let productsQuery = ProductModel.find(filter)
    .sort(sort)
    .skip(skip)
    .limit(limit);

  if (fields) {
    productsQuery = productsQuery.select(fields);
  } else {
    productsQuery = productsQuery
      .select('-description -features')
      .populate('brand', 'name slug image isActive')
      .populate('category', 'name slug image isActive');
  }

  const [data, total] = await Promise.all([
    productsQuery.lean(),
    ProductModel.countDocuments(filter),
  ]);

  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

const getAllProductsFromDBNew = async (query: TGetAllProductQueryType) => {
  const {
    page = 1,
    limit = 10,
    sort,
    searchTerm,
    brand,
    b,
    category,
    c,
    excludeSlug,
    includeInactive,
    p,
    price,
    stock,
    subCategory,
    subCategorySlug,
    tag,
    isAdminPanel,
  } = query;

  const shouldIncludeInactive =
    includeInactive === true || String(includeInactive) === 'true';
  const isFromAdminPanel =
    isAdminPanel === true || String(isAdminPanel) === 'true';

  const currentPage = toPositiveNumber(page, 1);
  const currentLimit = toPositiveNumber(limit, 10);
  const skip = (currentPage - 1) * currentLimit;

  const pipeline: PipelineStage[] = [];

  const searchTermValue = getString(searchTerm);
  const priceValue = getString(price || p);
  const stockValue = getString(stock);
  const tagValue = getString(tag);

  if (searchTermValue) {
    pipeline.push({
      $search: {
        index: 'ProductSearch',

        compound: {
          should: [
            // 1. Exact phrase in title
            {
              phrase: {
                query: searchTermValue,
                path: 'title',
                slop: 2,
                score: {
                  boost: {
                    value: 15,
                  },
                },
              },
            },

            // 2. Title match
            {
              text: {
                query: searchTermValue,
                path: 'title',
                score: {
                  boost: {
                    value: 10,
                  },
                },
                fuzzy: {
                  maxEdits: 1,
                  prefixLength: 2,
                },
              },
            },

            // 3. Brand
            {
              text: {
                query: searchTermValue,
                path: 'brandName',
                score: {
                  boost: {
                    value: 6,
                  },
                },
              },
            },

            // 4. Subcategory
            {
              text: {
                query: searchTermValue,
                path: 'subCategoryName',
                score: {
                  boost: {
                    value: 5,
                  },
                },
              },
            },

            // 5. Category
            {
              text: {
                query: searchTermValue,
                path: 'categoryName',
                score: {
                  boost: {
                    value: 4,
                  },
                },
              },
            },

            // 6. Features
            {
              text: {
                query: searchTermValue,
                path: 'features',
                score: {
                  boost: {
                    value: 2,
                  },
                },
              },
            },

            // 7. Tags
            {
              text: {
                query: searchTermValue,
                path: 'tags',
                score: {
                  boost: {
                    value: 2,
                  },
                },
              },
            },

            // // 8. Description
            {
              text: {
                query: searchTermValue,
                path: 'sku',
                score: {
                  boost: {
                    value: 1,
                  },
                },
              },
            },
          ],

          minimumShouldMatch: 1,

          ...(shouldIncludeInactive
            ? {}
            : {
                filter: [
                  {
                    equals: {
                      value: true,
                      path: 'isActive',
                    },
                  },
                ],
              }),
        },
      },
    });

    pipeline.push({
      $addFields: {
        score: { $meta: 'searchScore' },
      },
    });
  }

  if (!shouldIncludeInactive) {
    pipeline.push({
      $match: {
        isActive: true,
        isDeleted: { $ne: true },
      },
    });
  } else {
    pipeline.push({
      $match: {
        isDeleted: { $ne: true },
      },
    });
  }

  if (excludeSlug) {
    pipeline.push({
      $match: {
        slug: {
          $ne: encodeURI(excludeSlug),
        },
      },
    });
  }

  const filterCategory = getString(category || c);
  const filterSubCategory = getString(subCategory || subCategorySlug);
  const filterBrands =
    getString(brand || b)
      ?.split(',')
      ?.map(v => decodeURIComponent(v.trim()))
      .filter(Boolean) ?? [];

  const brandIds = filterBrands
    .filter(v => mongoose.isValidObjectId(v))
    .map(v => new Types.ObjectId(v));

  const brandTexts = filterBrands.filter(v => !mongoose.isValidObjectId(v));

  const emptyResult = () => ({
    data: [],
    meta: {
      page: currentPage,
      limit: currentLimit,
      total: 0,
      totalPages: 1,
    },
  });

  // Resolve category/brand slugs & tag regex against small lookup collections
  // in parallel so we can $match directly on indexed Product fields before $lookup.
  const needsCategorySlugLookup =
    Boolean(filterCategory) &&
    isSlug(filterCategory) &&
    !mongoose.isValidObjectId(filterCategory);
  const needsBrandTextLookup = brandTexts.length > 0;
  const needsTagCategoryLookup =
    tagValue === 'industrial' || tagValue === 'home';

  const [categoryBySlugDoc, matchedBrandDocs, matchedTagCategoryDocs] =
    await Promise.all([
      needsCategorySlugLookup
        ? CategoryModel.findOne({ slug: encodeURI(filterCategory) })
            .select('_id')
            .lean()
        : Promise.resolve(null),
      needsBrandTextLookup
        ? BrandModel.find({
            $or: [
              { slug: { $in: brandTexts } },
              { name: { $in: brandTexts } },
            ],
          })
            .select('_id')
            .lean()
        : Promise.resolve([]),
      needsTagCategoryLookup
        ? CategoryModel.find({
            name: {
              $regex:
                tagValue === 'industrial'
                  ? /tool|machine|industrial|welding|cutting/i
                  : /home|fan|cleaning|cooler/i,
            },
          })
            .select('_id')
            .lean()
        : Promise.resolve([]),
    ]);

  if (filterCategory && mongoose.isValidObjectId(filterCategory)) {
    pipeline.push({
      $match: {
        category: new Types.ObjectId(filterCategory),
      },
    });
  } else if (needsCategorySlugLookup) {
    if (!categoryBySlugDoc) {
      return emptyResult();
    }
    pipeline.push({
      $match: {
        category: categoryBySlugDoc._id,
      },
    });
  }

  if (filterBrands.length > 0) {
    const resolvedBrandIds = [
      ...brandIds,
      ...matchedBrandDocs.map(doc => doc._id),
    ];
    if (resolvedBrandIds.length === 0) {
      return emptyResult();
    }
    pipeline.push({
      $match: {
        brand: { $in: resolvedBrandIds },
      },
    });
  }

  if (needsTagCategoryLookup) {
    if (matchedTagCategoryDocs.length === 0) {
      return emptyResult();
    }
    pipeline.push({
      $match: {
        category: { $in: matchedTagCategoryDocs.map(doc => doc._id) },
      },
    });
  }

  if (filterSubCategory) {
    pipeline.push({
      $match: {
        subCategorySlug: filterSubCategory,
      },
    });
  }

  if (priceValue) {
    let priceQuery: Record<string, any> = {};
    if (priceValue === 'under-10000') {
      priceQuery = { $lt: 10000 };
    } else if (priceValue === '10000-50000') {
      priceQuery = { $gte: 10000, $lt: 50000 };
    } else if (priceValue === '50000-plus') {
      priceQuery = { $gte: 50000 };
    } else {
      const customRange = parseCustomPriceRange(priceValue);
      if (customRange) {
        if (customRange.min !== undefined) priceQuery.$gte = customRange.min;
        if (customRange.max !== undefined) priceQuery.$lte = customRange.max;
      }
    }

    if (Object.keys(priceQuery).length > 0) {
      pipeline.push({
        $match: {
          price: priceQuery,
        },
      });
    }
  }

  //  Stock & Tag filters
  if (stockValue === 'in-stock') {
    pipeline.push({
      $match: {
        $or: [
          { stock: { $gt: 0 } },
          { stock: { $exists: false } },
          { stock: null },
        ],
      },
    });
  }

  if (stockValue === 'featured' || tagValue === 'featured') {
    pipeline.push({
      $match: {
        $or: [
          { isFeatured: true },
          { badge: { $regex: 'featured', $options: 'i' } },
        ],
      },
    });
  }

  if (stockValue === 'sale' || tagValue === 'sale') {
    pipeline.push({
      $match: {
        $or: [
          { oldPrice: { $exists: true, $ne: null } },
          { badge: { $regex: 'sale|%', $options: 'i' } },
        ],
      },
    });
  }

  if (tagValue === 'latest') {
    pipeline.push({
      $match: {
        $or: [{ badge: { $exists: false } }, { badge: { $not: /old/i } }],
      },
    });
  }

  const sortValue = getString(sort);
  // eslint-disable-next-line no-useless-assignment
  let sortStage: Record<string, any> = {};

  if (sortValue === 'price-asc') {
    sortStage = { price: 1, createdAt: -1, _id: -1 };
  } else if (sortValue === 'price-desc') {
    sortStage = { price: -1, createdAt: -1, _id: -1 };
  } else if (sortValue === 'oldest') {
    sortStage = { createdAt: 1, _id: 1 };
  } else {
    if (searchTermValue) {
      sortStage = { score: -1 };
    } else {
      sortStage = { createdAt: -1, _id: -1 };
    }
  }

  pipeline.push({
    $sort: sortStage,
  });

  // Run $lookup, $unwind, and $project ONLY on the paginated slice inside $facet.data
  const postPaginationStages: PipelineStage.FacetPipelineStage[] = [
    {
      $skip: skip,
    },
    {
      $limit: currentLimit,
    },
    {
      $lookup: {
        from: 'categories',
        let: {
          categoryId: '$category',
          productSubCategorySlug: '$subCategorySlug',
        },
        as: 'categoryDetails',
        pipeline: [
          {
            $match: {
              $expr: {
                $eq: ['$_id', '$$categoryId'],
              },
            },
          },
          {
            $project: {
              name: 1,
              image: 1,
              slug: 1,
              accent: 1,
              description: 1,
              metaTitle: 1,
              metaDescription: 1,
              isActive: 1,
              subCategories: {
                $filter: {
                  input: '$subCategories',
                  as: 'subCategory',
                  cond: {
                    $eq: ['$$subCategory.slug', '$$productSubCategorySlug'],
                  },
                },
              },
            },
          },
        ],
      },
    },
    {
      $lookup: {
        from: 'brands',
        localField: 'brand',
        foreignField: '_id',
        as: 'brandDetails',
      },
    },
    {
      $unwind: {
        path: '$categoryDetails',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $unwind: {
        path: '$categoryDetails.subCategories',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $unwind: {
        path: '$brandDetails',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $addFields: {
        categoryId: { $ifNull: ['$categoryDetails._id', null] },
        categoryName: { $ifNull: ['$categoryDetails.name', null] },
        categorySlug: { $ifNull: ['$categoryDetails.slug', null] },
        categoryImage: { $ifNull: ['$categoryDetails.image', null] },
        isCategoryActive: {
          $ifNull: ['$categoryDetails.isActive', false],
        },
        categoryAccent: {
          $ifNull: ['$categoryDetails.accent', null],
        },
        subCategoryName: {
          $ifNull: ['$categoryDetails.subCategories.name', null],
        },
        subCategoryImage: {
          $ifNull: ['$categoryDetails.subCategories.image', null],
        },
        subCategorySlug: {
          $ifNull: ['$categoryDetails.subCategories.slug', null],
        },
        isSubCategoryActive: {
          $cond: {
            if: { $eq: [{ $ifNull: ['$subCategorySlug', null] }, null] },
            then: true,
            else: { $ifNull: ['$categoryDetails.subCategories.isActive', false] },
          },
        },
        subCategoryAccent: {
          $ifNull: ['$categoryDetails.subCategories.accent', null],
        },
        brandId: { $ifNull: ['$brandDetails._id', null] },
        brandName: { $ifNull: ['$brandDetails.name', null] },
        brandImage: { $ifNull: ['$brandDetails.image', null] },
        brandSlug: { $ifNull: ['$brandDetails.slug', null] },
        isBrandActive: { $ifNull: ['$brandDetails.isActive', false] },
        metaTitle: { $ifNull: ['$metaTitle', null] },
        metaDescription: { $ifNull: ['$metaDescription', null] },
      },
    },
    {
      $addFields: {
        brand: '$brandDetails',
        category: '$categoryDetails',
      },
    },
    {
      $project: {
        description: 0,
        features: 0,
        brandDetails: 0,
        categoryDetails: 0,
        'brand.description': 0,
        'category.description': 0,
        'category.metaTitle': 0,
        'category.metaDescription': 0,
        'category.subCategories.description': 0,
        'category.subCategories.metaTitle': 0,
        'category.subCategories.metaDescription': 0,
      },
    },
  ];

  if (isFromAdminPanel) {
    postPaginationStages.push({
      $project: {
        metaTitle: 0,
        metaDescription: 0,
        youtubeVideoUrl: 0,
        youtubeVideoId: 0,
      },
    });
  }

  let data: any[];
  let total: number;

  if (searchTermValue) {
    // Atlas $search path: keep the single-pass $facet (search must run first).
    const result = await ProductModel.aggregate([
      ...pipeline,
      {
        $facet: {
          data: postPaginationStages,
          meta: [{ $count: 'total' }],
        },
      },
    ]);
    data = result?.[0]?.data;
    total = result?.[0]?.meta?.[0]?.total || 0;
  } else {
    // Non-search path: run the page query and the count query separately.
    // $facet forces every matched full document through memory just to count;
    // a separate $count (no sort, no lookups) can use the indexes instead.
    const countPipeline: PipelineStage[] = pipeline.slice(0, -1); // drop $sort
    const [pageData, countResult] = await Promise.all([
      ProductModel.aggregate([...pipeline, ...(postPaginationStages as PipelineStage[])]),
      ProductModel.aggregate([...countPipeline, { $count: 'total' }]),
    ]);
    data = pageData;
    total = countResult?.[0]?.total || 0;
  }

  const totalPages = Math.ceil(total / currentLimit) || 1;

  return {
    data,
    meta: {
      page: currentPage,
      limit: currentLimit,
      total,
      totalPages,
    },
  };
};

const getProductDetailsForAdmin = async (id: string) => {
  const pipeline: PipelineStage[] = [];

  pipeline.push({
    $match: {
      _id: new Types.ObjectId(id),
    },
  });
  // Lookup Category Details
  pipeline.push({
    $lookup: {
      from: 'categories',
      let: {
        categoryId: '$category',
        productSubCategorySlug: '$subCategorySlug',
      },
      as: 'categoryDetails',
      pipeline: [
        {
          $match: {
            $expr: {
              $eq: ['$_id', '$$categoryId'],
            },
          },
        },
        {
          $project: {
            name: 1,
            image: 1,
            slug: 1,
            accent: 1,
            description: 1,
            metaTitle: 1,
            metaDescription: 1,
            isActive: 1,
            subCategories: {
              $filter: {
                input: '$subCategories',
                as: 'subCategory',
                cond: {
                  $eq: ['$$subCategory.slug', '$$productSubCategorySlug'],
                },
              },
            },
          },
        },
      ],
    },
  });

  // Lookup Brand Details
  pipeline.push({
    $lookup: {
      from: 'brands',
      localField: 'brand',
      foreignField: '_id',
      as: 'brandDetails',
    },
  });

  pipeline.push({
    $unwind: {
      path: '$categoryDetails',
      preserveNullAndEmptyArrays: true,
    },
  });

  pipeline.push({
    $unwind: {
      path: '$categoryDetails.subCategories',
      preserveNullAndEmptyArrays: true,
    },
  });

  pipeline.push({
    $unwind: {
      path: '$brandDetails',
      preserveNullAndEmptyArrays: true,
    },
  });

  pipeline.push({
    $addFields: {
      categoryId: { $ifNull: ['$categoryDetails._id', null] },
      categoryName: { $ifNull: ['$categoryDetails.name', null] },
      categorySlug: { $ifNull: ['$categoryDetails.slug', null] },
      categoryImage: { $ifNull: ['$categoryDetails.image', null] },
      categoryDescription: {
        $ifNull: ['$categoryDetails.description', null],
      },
      categoryMetaTitle: {
        $ifNull: ['$categoryDetails.metaTitle', null],
      },
      categoryMetaDescription: {
        $ifNull: ['$categoryDetails.metaDescription', null],
      },
      isCategoryActive: {
        $ifNull: ['$categoryDetails.isActive', false],
      },
      categoryAccent: {
        $ifNull: ['$categoryDetails.accent', null],
      },

      subCategoryName: {
        $ifNull: ['$categoryDetails.subCategories.name', null],
      },
      subCategoryImage: {
        $ifNull: ['$categoryDetails.subCategories.image', null],
      },
      subCategorySlug: {
        $ifNull: ['$categoryDetails.subCategories.slug', null],
      },
      subCategoryDescription: {
        $ifNull: ['$categoryDetails.subCategories.description', null],
      },
      subCategoryMetaTitle: {
        $ifNull: ['$categoryDetails.subCategories.metaTitle', null],
      },
      subCategoryMetaDescription: {
        $ifNull: ['$categoryDetails.subCategories.metaDescription', null],
      },
      isSubCategoryActive: {
        $cond: {
          if: { $eq: [{ $ifNull: ['$subCategorySlug', null] }, null] },
          then: true,
          else: { $ifNull: ['$categoryDetails.subCategories.isActive', false] },
        },
      },
      subCategoryAccent: {
        $ifNull: ['$categoryDetails.subCategories.accent', null],
      },

      brandId: { $ifNull: ['$brandDetails._id', null] },
      brandName: { $ifNull: ['$brandDetails.name', null] },
      brandImage: { $ifNull: ['$brandDetails.image', null] },
      brandSlug: { $ifNull: ['$brandDetails.slug', null] },
      brandDescription: { $ifNull: ['$brandDetails.description', null] },
      isBrandActive: { $ifNull: ['$brandDetails.isActive', false] },

      // ?? --------------- Customer Name: --------------
      metaTitle: { $ifNull: ['$metaTitle', null] },
      metaDescription: { $ifNull: ['$metaDescription', null] },
    },
  });

  pipeline.push({
    $project: {
      brandDetails: 0,
      categoryDetails: 0,
    },
  });

  const product = await ProductModel.aggregate(pipeline);

  if (!product?.[0]) {
    throw new AppError(httpStatus.NOT_FOUND, 'Product not found.');
  }

  return product;
};

// 3. getAllActiveProductsFromDB
// const getAllActiveProductsFromDB = async (query: Record<string, unknown>) =>
//   getAllProductsFromDB({ ...query, includeInactive: undefined });
const getAllActiveProductsFromDB = async (query: Record<string, unknown>) => {
  return await getAllProductsFromDBNew({
    ...query,

    includeInactive: undefined,
    isAdminPanel: false,
  });
};

// 4. getProductBySlugFromDB
const getProductBySlugFromDB = async (slug: string) => {
  const doc = await ProductModel.findOne({
    slug: normalizeSlug(slug),
    isDeleted: { $ne: true },
  })
    .populate('brand')
    .populate('category')
    .lean();
  if (!doc) throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');
  return doc;
};

// 5. getActiveProductBySlugFromDB
const getActiveProductBySlugFromDB = async (slug: string) => {
  const doc = await ProductModel.findOne({
    slug: normalizeSlug(slug),
    isActive: true,
    isDeleted: { $ne: true },
  })
    .populate({ path: 'brand', match: { isActive: true } })
    .populate({ path: 'category', match: { isActive: true } })
    .lean();

  // console.log(doc)

  // if (!doc || !doc.brand || !doc.category)
  //   throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');

  if (!doc) throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');

  return doc;
};

// 4. updateProductIntoDB
const updateProductIntoDB = async (
  slug: string,
  payload: Partial<IProduct>,
  imageFiles?: MulterFile[] | { [fieldname: string]: MulterFile[] },
) => {
  const existingProduct = await ProductModel.findOne({
    slug,
    isDeleted: { $ne: true },
  }).select('images category subCategorySlug');

  if (!existingProduct) {
    throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');
  }

  const files = Array.isArray(imageFiles)
    ? imageFiles
    : Object.values(imageFiles ?? {}).flat();
  const uploadedImages: string[] = [];

  try {
    for (const imageFile of files) {
      const { secure_url } = await sendImageToR2(imageFile, R2_FOLDERS.PRODUCT);
      uploadedImages.push(secure_url);
    }

    const existingImages = existingProduct.images ?? [];
    const retainedImages = Array.isArray(payload.images)
      ? payload.images
      : existingImages;
    const nextImages = Array.from(
      new Set(
        uploadedImages.length > 0
          ? [...retainedImages, ...uploadedImages]
          : retainedImages,
      ),
    );
    const shouldUpdateYoutubeVideoUrl = Object.prototype.hasOwnProperty.call(
      payload,
      'youtubeVideoUrl',
    );
    const shouldUpdateSellingUnit = Object.prototype.hasOwnProperty.call(
      payload,
      'sellingUnit',
    );
    const youtubeVideoUrl = shouldUpdateYoutubeVideoUrl
      ? normalizeYouTubeVideoUrl(payload.youtubeVideoUrl)
      : undefined;
    const youtubeVideoId = youtubeVideoUrl
      ? extractYouTubeVideoId(youtubeVideoUrl)
      : undefined;

    if (nextImages.length > MAX_PRODUCT_IMAGES) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `You can upload up to ${MAX_PRODUCT_IMAGES} product images!`,
      );
    }

    const updateSet: Record<string, unknown> = {
      ...payload,
      slug: payload.slug ? normalizeSlug(String(payload.slug)) : payload.slug,
      images: nextImages,
    };

    if (shouldUpdateSellingUnit) {
      updateSet.sellingUnit =
        normalizeSellingUnit(payload.sellingUnit) ?? DEFAULT_SELLING_UNIT;
    }

    if (payload.brand !== undefined) {
      const brandDoc = await BrandModel.findById(payload.brand).lean();
      if (!brandDoc) {
        throw new AppError(httpStatus.NOT_FOUND, 'Brand not found!');
      }
      updateSet.brandName = brandDoc?.name;
    }

    const updateCategory = payload.category ?? existingProduct.category;
    if (payload.category !== undefined) {
      const categoryDoc = await CategoryModel.findById(updateCategory).lean();
      if (!categoryDoc) {
        throw new AppError(httpStatus.NOT_FOUND, 'Category not found!');
      }

      // ?? Resolve the subCategory :

      // ?? sub category slug:
      const subCategorySlug =
        payload.subCategorySlug ?? existingProduct.subCategorySlug;
      const subCategoryDoc = categoryDoc.subCategories?.find(
        sub => sub.slug === subCategorySlug,
      );

      if (!subCategoryDoc) {
        throw new AppError(
          httpStatus.NOT_FOUND,
          'Subcategory not found inside this category.',
        );
      }

      updateSet.categoryName = categoryDoc?.name;
      updateSet.subCategoryName = subCategoryDoc?.name;
    }

    const updateQuery: Record<string, unknown> = { $set: updateSet };

    if (shouldUpdateYoutubeVideoUrl) {
      if (youtubeVideoUrl) {
        updateSet.youtubeVideoUrl = youtubeVideoUrl;
        updateSet.youtubeVideoId = youtubeVideoId;
      } else {
        delete updateSet.youtubeVideoUrl;
        delete updateSet.youtubeVideoId;
        updateQuery.$unset = { youtubeVideoUrl: '', youtubeVideoId: '' };
      }
    }

    const updated = await ProductModel.findOneAndUpdate(
      { slug, isDeleted: { $ne: true } },
      updateQuery,
      {
        returnDocument: 'after',
        runValidators: true,
      },
    );

    if (!updated) {
      await Promise.all(uploadedImages.map(url => deleteImageByUrl(url)));
      throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');
    }

    const removedImages = existingImages.filter(
      url => !nextImages.includes(url),
    );

    if (removedImages.length > 0) {
      await Promise.allSettled(removedImages.map(url => deleteImageByUrl(url)));
    }

    notifyProductChanged(updated._id);

    return updated;
  } catch (error) {
    await Promise.all(uploadedImages.map(url => deleteImageByUrl(url)));

    throw error;
  }
};

// 5. deleteProductFromDB (Soft delete to trash)
const deleteProductFromDB = async (slug: string) => {
  const product = await ProductModel.findOneAndUpdate(
    { slug, isDeleted: { $ne: true } },
    {
      isActive: false,
      isDeleted: true,
      deletedAt: new Date(),
    },
    { returnDocument: 'after' },
  );
  if (!product) {
    throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');
  }

  notifyProductDeleted(product._id);

  return product;
};

// 5.1. getTrashProductsFromDB (Admin - Aggregation Pipeline)
const getTrashProductsFromDB = async (query: Record<string, unknown> = {}) => {
  const {
    page = 1,
    limit = DEFAULT_PRODUCTS_LIMIT,
    sort,
    searchTerm,
    brand,
    b,
    category,
    c,
    subCategory,
    subCategorySlug,
  } = query;

  const currentPage = toPositiveNumber(page, 1);
  const currentLimit = toPositiveNumber(limit, DEFAULT_PRODUCTS_LIMIT);
  const skip = (currentPage - 1) * currentLimit;

  const pipeline: PipelineStage[] = [];

  const searchTermValue = getString(searchTerm);

  if (searchTermValue) {
    pipeline.push({
      $search: {
        index: 'ProductSearch',
        compound: {
          should: [
            {
              phrase: {
                query: searchTermValue,
                path: 'title',
                slop: 2,
                score: { boost: { value: 15 } },
              },
            },
            {
              text: {
                query: searchTermValue,
                path: 'title',
                score: { boost: { value: 10 } },
                fuzzy: { maxEdits: 1, prefixLength: 2 },
              },
            },
            {
              text: {
                query: searchTermValue,
                path: 'brandName',
                score: { boost: { value: 6 } },
              },
            },
            {
              text: {
                query: searchTermValue,
                path: 'subCategoryName',
                score: { boost: { value: 5 } },
              },
            },
            {
              text: {
                query: searchTermValue,
                path: 'categoryName',
                score: { boost: { value: 4 } },
              },
            },
            {
              text: {
                query: searchTermValue,
                path: 'sku',
                score: { boost: { value: 2 } },
              },
            },
          ],
          minimumShouldMatch: 1,
        },
      },
    });

    pipeline.push({
      $addFields: {
        score: { $meta: 'searchScore' },
      },
    });
  }

  // Strictly match only deleted (trash) products
  pipeline.push({
    $match: {
      isDeleted: true,
    },
  });

  const filterCategory = getString(category || c);
  const filterSubCategory = getString(subCategory || subCategorySlug);
  const filterBrands =
    getString(brand || b)
      ?.split(',')
      ?.map(v => decodeURIComponent(v.trim()))
      .filter(Boolean) ?? [];

  const brandIds = filterBrands
    .filter(v => mongoose.isValidObjectId(v))
    .map(v => new Types.ObjectId(v));
  const brandTexts = filterBrands.filter(v => !mongoose.isValidObjectId(v));

  if (filterCategory && mongoose.isValidObjectId(filterCategory)) {
    pipeline.push({
      $match: {
        category: new Types.ObjectId(filterCategory),
      },
    });
  }

  if (filterSubCategory) {
    pipeline.push({
      $match: {
        subCategorySlug: filterSubCategory,
      },
    });
  }

  // Lookup Category Details
  pipeline.push({
    $lookup: {
      from: 'categories',
      let: {
        categoryId: '$category',
        productSubCategorySlug: '$subCategorySlug',
      },
      as: 'categoryDetails',
      pipeline: [
        {
          $match: {
            $expr: {
              $eq: ['$_id', '$$categoryId'],
            },
          },
        },
        {
          $project: {
            name: 1,
            image: 1,
            slug: 1,
            accent: 1,
            isActive: 1,
            subCategories: {
              $filter: {
                input: '$subCategories',
                as: 'subCategory',
                cond: {
                  $eq: ['$$subCategory.slug', '$$productSubCategorySlug'],
                },
              },
            },
          },
        },
      ],
    },
  });

  // Lookup Brand Details
  pipeline.push({
    $lookup: {
      from: 'brands',
      localField: 'brand',
      foreignField: '_id',
      as: 'brandDetails',
    },
  });

  pipeline.push({
    $unwind: {
      path: '$categoryDetails',
      preserveNullAndEmptyArrays: true,
    },
  });

  pipeline.push({
    $unwind: {
      path: '$categoryDetails.subCategories',
      preserveNullAndEmptyArrays: true,
    },
  });

  pipeline.push({
    $unwind: {
      path: '$brandDetails',
      preserveNullAndEmptyArrays: true,
    },
  });

  // Sorting
  const sortValue = getString(sort);
  let sortStage: Record<string, any> = {};

  if (sortValue === 'price-asc') {
    sortStage = { price: 1, deletedAt: -1, _id: -1 };
  } else if (sortValue === 'price-desc') {
    sortStage = { price: -1, deletedAt: -1, _id: -1 };
  } else if (sortValue === 'oldest') {
    sortStage = { deletedAt: 1, _id: 1 };
  } else if (searchTermValue) {
    sortStage = { score: -1, deletedAt: -1 };
  } else {
    sortStage = { deletedAt: -1, _id: -1 };
  }

  pipeline.push({
    $sort: sortStage,
  });

  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const nowDate = new Date();

  pipeline.push({
    $addFields: {
      categoryId: { $ifNull: ['$categoryDetails._id', null] },
      categoryName: { $ifNull: ['$categoryDetails.name', null] },
      categorySlug: { $ifNull: ['$categoryDetails.slug', null] },
      categoryImage: { $ifNull: ['$categoryDetails.image', null] },
      isCategoryActive: { $ifNull: ['$categoryDetails.isActive', false] },
      categoryAccent: { $ifNull: ['$categoryDetails.accent', null] },

      subCategoryName: {
        $ifNull: ['$categoryDetails.subCategories.name', null],
      },
      subCategoryImage: {
        $ifNull: ['$categoryDetails.subCategories.image', null],
      },
      subCategorySlug: {
        $ifNull: ['$categoryDetails.subCategories.slug', null],
      },
      isSubCategoryActive: {
        $cond: {
          if: { $eq: [{ $ifNull: ['$subCategorySlug', null] }, null] },
          then: true,
          else: { $ifNull: ['$categoryDetails.subCategories.isActive', false] },
        },
      },
      subCategoryAccent: {
        $ifNull: ['$categoryDetails.subCategories.accent', null],
      },

      brandId: { $ifNull: ['$brandDetails._id', null] },
      brandName: { $ifNull: ['$brandDetails.name', null] },
      brandImage: { $ifNull: ['$brandDetails.image', null] },
      brandSlug: { $ifNull: ['$brandDetails.slug', null] },
      isBrandActive: { $ifNull: ['$brandDetails.isActive', false] },

      purgeAt: {
        $add: [{ $ifNull: ['$deletedAt', nowDate] }, THIRTY_DAYS_MS],
      },
      daysRemaining: {
        $max: [
          0,
          {
            $ceil: {
              $divide: [
                {
                  $subtract: [
                    {
                      $add: [
                        { $ifNull: ['$deletedAt', nowDate] },
                        THIRTY_DAYS_MS,
                      ],
                    },
                    nowDate,
                  ],
                },
                ONE_DAY_MS,
              ],
            },
          },
        ],
      },
    },
  });

  if (
    filterCategory &&
    isSlug(filterCategory) &&
    !mongoose.isValidObjectId(filterCategory)
  ) {
    pipeline.push({
      $match: {
        categorySlug: encodeURI(filterCategory),
      },
    });
  }

  const brandFilter: PipelineStage.Match['$match'] = {
    $or: [],
  };

  if (brandIds.length > 0) {
    brandFilter.$or!.push({
      brand: { $in: brandIds },
    });
  }

  if (brandTexts.length > 0) {
    brandFilter.$or!.push(
      { brandSlug: { $in: brandTexts } },
      { brandName: { $in: brandTexts } },
    );
  }

  if (brandFilter.$or!.length > 0) {
    pipeline.push({
      $match: brandFilter,
    });
  }

  pipeline.push({
    $addFields: {
      brand: '$brandDetails',
      category: '$categoryDetails',
    },
  });

  pipeline.push({
    $project: {
      description: 0,
      features: 0,
      metaTitle: 0,
      metaDescription: 0,
      youtubeVideoUrl: 0,
      youtubeVideoId: 0,
      brandDetails: 0,
      categoryDetails: 0,
      'brand.description': 0,
    },
  });

  pipeline.push({
    $facet: {
      data: [{ $skip: skip }, { $limit: currentLimit }],
      meta: [{ $count: 'total' }],
    },
  });

  const result = await ProductModel.aggregate(pipeline);

  const data = result?.[0]?.data ?? [];
  const total = result?.[0]?.meta?.[0]?.total || 0;
  const totalPages = Math.ceil(total / currentLimit) || 1;

  return {
    data,
    meta: {
      page: currentPage,
      limit: currentLimit,
      total,
      totalPages,
    },
  };
};

// 5.2. restoreProductFromDB (Admin)
const restoreProductFromDB = async (id: string) => {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid product ID!');
  }

  const product = await ProductModel.findOneAndUpdate(
    { _id: id, isDeleted: true },
    {
      isDeleted: false,
      deletedAt: null,
      isActive: true,
    },
    { returnDocument: 'after' },
  );

  if (!product) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      'Product not found in trash or already restored!',
    );
  }

  notifyProductChanged(product._id);

  return product;
};

// 5.3. forceDeleteProductFromDB (Permanent Delete from DB & R2)
const forceDeleteProductFromDB = async (id: string) => {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid product ID!');
  }

  const product = await ProductModel.findOneAndDelete({
    _id: id,
    isDeleted: true,
  });

  if (!product) {
    throw new AppError(httpStatus.NOT_FOUND, 'Product not found in trash!');
  }

  if (product.images && product.images.length > 0) {
    await Promise.allSettled(product.images.map(url => deleteImageByUrl(url)));
  }

  return product;
};

// 6. getProductsByCategorySlugFromDB
const getProductsByCategorySlugFromDB = async (
  slug: string,
  query: Record<string, unknown> = {},
) => {
  const category = await CategoryModel.findOne({ slug, isActive: true }).lean();
  if (!category) {
    throw new AppError(httpStatus.NOT_FOUND, 'Category not found!');
  }
  return getAllProductsFromDB({ ...query, c: slug });
};

// 7. getProductsBySubCategorySlugFromDB
const getProductsBySubCategorySlugFromDB = async (
  subCategorySlug: string,
  query: Record<string, unknown> = {},
) => {
  const category = await CategoryModel.findOne({
    isActive: true,
    subCategories: {
      $elemMatch: {
        slug: subCategorySlug,
        isActive: { $ne: false },
      },
    },
  }).lean();

  if (!category) {
    throw new AppError(httpStatus.NOT_FOUND, 'SubCategory not found!');
  }

  return getAllProductsFromDB({ ...query, subCategorySlug });
};

// 8. searchProducts
const searchProducts = async (searchTerm: string, limit = 10) => {
  if (!searchTerm || searchTerm.trim().length < 2) {
    return { products: [], suggestions: [] };
  }

  const terms = searchTerm.trim();

  const searchStage = {
    $search: {
      index: 'ProductSearch',

      compound: {
        should: [
          // 1. Exact phrase in title
          {
            phrase: {
              query: terms,
              path: 'title',
              slop: 2,
              score: {
                boost: {
                  value: 15,
                },
              },
            },
          },

          // 2. Title match
          {
            text: {
              query: terms,
              path: 'title',
              score: {
                boost: {
                  value: 10,
                },
              },
              fuzzy: {
                maxEdits: 1,
                prefixLength: 2,
              },
            },
          },

          // 3. Brand
          {
            text: {
              query: terms,
              path: 'brandName',
              score: {
                boost: {
                  value: 6,
                },
              },
            },
          },

          // 4. Subcategory
          {
            text: {
              query: terms,
              path: 'subCategoryName',
              score: {
                boost: {
                  value: 5,
                },
              },
            },
          },

          // 5. Category
          {
            text: {
              query: terms,
              path: 'categoryName',
              score: {
                boost: {
                  value: 4,
                },
              },
            },
          },

          // 6. Features
          {
            text: {
              query: terms,
              path: 'features',
              score: {
                boost: {
                  value: 2,
                },
              },
            },
          },

          // 7. Tags
          {
            text: {
              query: terms,
              path: 'tags',
              score: {
                boost: {
                  value: 2,
                },
              },
            },
          },

          {
            text: {
              query: terms,
              path: 'sku',
              score: {
                boost: {
                  value: 1,
                },
              },
            },
          },

          // 8. Description
          // {
          //   text: {
          //     query: terms,
          //     path: 'description',
          //     score: {
          //       boost: {
          //         value: 1,
          //       },
          //     },
          //   },
          // },
        ],

        minimumShouldMatch: 1,

        filter: [
          {
            equals: {
              value: true,
              path: 'isActive',
            },
          },
        ],
      },
    },
  };

  const pipeline: PipelineStage[] = [
    searchStage,
    {
      $match: {
        isActive: true,
        isDeleted: { $ne: true },
      },
    },
    {
      $addFields: {
        score: { $meta: 'searchScore' },
      },
    },
    {
      $sort: { score: -1 },
    },
    {
      $limit: limit,
    },
    {
      $lookup: {
        from: 'brands',
        localField: 'brand',
        foreignField: '_id',
        as: 'brandDetails',
      },
    },
    {
      $lookup: {
        from: 'categories',
        let: {
          categoryId: '$category',
          productSubCategorySlug: '$subCategorySlug',
        },
        as: 'categoryDetails',
        pipeline: [
          {
            $match: {
              $expr: {
                $eq: ['$_id', '$$categoryId'],
              },
            },
          },
          {
            $project: {
              name: 1,
              image: 1,
              slug: 1,
              accent: 1,
              description: 1,
              metaTitle: 1,
              metaDescription: 1,
              isActive: true,
              subCategories: {
                $filter: {
                  input: '$subCategories',
                  as: 'subCategory',
                  cond: {
                    $eq: ['$$subCategory.slug', '$$productSubCategorySlug'],
                  },
                },
              },
            },
          },
        ],
      },
    },
    {
      $unwind: {
        path: '$categoryDetails',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $unwind: {
        path: '$brandDetails',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $addFields: {
        brand: '$brandDetails',
        category: '$categoryDetails',
      },
    },
    {
      $project: {
        title: 1,
        slug: 1,
        images: 1,
        imageAlt: 1,
        price: 1,
        oldPrice: 1,
        badge: 1,
        rating: 1,
        brandName: '$brandName',
        categoryName: '$categoryName',
        subCategoryName: '$subCategoryName',
        stock: 1,
        isNoCOD: 1,
        // brandDetails: 0,
        // categoryDetails: 0,
      },
    },
  ];

  const products = await ProductModel.aggregate(pipeline);

  const suggestions = products.map((p: any) => ({
    title: p.title,
    slug: p.slug,
  }));

  return { products, suggestions };
};

// // 7. getProductsBySubCategorySlugFromDB
// const getProductsBySubCategorySlugFromDB = async (subCategorySlug: string) => {
//     // find category that contains this subcategory
//     const category = await CategoryModel.findOne({
//         'subCategories.slug': subCategorySlug,
//         isActive: true,
//     }).lean();

//     if (!category) {
//         throw new AppError(httpStatus.NOT_FOUND, 'SubCategory not found!');
//     }

//     // find the exact subcategory object
//     const subCategory = category.subCategories.find(sc => sc.slug === subCategorySlug && sc.isActive);

//     if (!subCategory) {
//         throw new AppError(httpStatus.NOT_FOUND, 'SubCategory not active!');
//     }

//     // now query products using slug (NOT _id)
//     return ProductModel.find({ subCategorySlug, isActive: true })
//         .populate('brand')
//         .populate('category')
//         .lean();
// };

export const ProductService = {
  createProductIntoDB,
  getAllProductsFromDB,
  getAllActiveProductsFromDB,
  getProductBySlugFromDB,
  getActiveProductBySlugFromDB,
  updateProductIntoDB,
  deleteProductFromDB,
  getProductsByCategorySlugFromDB,
  getProductsBySubCategorySlugFromDB,
  searchProducts,

  // New endpoints:
  getAllProductsFromDBNew,
  getProductDetailsForAdmin,

  // Trash & Recovery:
  getTrashProductsFromDB,
  restoreProductFromDB,
  forceDeleteProductFromDB,
};
