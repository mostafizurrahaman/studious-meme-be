import httpStatus from 'http-status';
import { JwtPayload } from 'jsonwebtoken';
import { AppError, asyncHandler, sendResponse } from '../../utils';
import { verifyToken } from '../../lib';
import config from '../../config';
import UserModel from '../User/user.model';
import { ROLE } from '../User/user.constant';
import { ProductService } from './product.service';
import { getParam } from '../../lib/getParam';
import { TGetAllProductQueryType } from './product.validation';

const canViewInactiveProducts = async (authHeader?: string) => {
  const token = authHeader?.replace('Bearer ', '').trim();
  if (!token) return false;

  try {
    const decoded = verifyToken(token, config.jwt.access_secret!) as JwtPayload;
    const user = await UserModel.findById(decoded._id)
      .select('role isActive isDeleted isVerifiedByOTP')
      .lean();

    if (!user || !user.isActive || user.isDeleted || !user.isVerifiedByOTP) {
      return false;
    }

    return (
      user.role === ROLE.ADMIN ||
      user.role === ROLE.SUPER_ADMIN ||
      user.role === ROLE.MODERATOR
    );
  } catch {
    return false;
  }
};

// 1. createProduct
const createProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.createProductIntoDB(req.body, req.files);

  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    message: 'Product created successfully!',
    data: result,
  });
});

// 2. getAllProducts
const getAllProducts = asyncHandler(async (req, res) => {
  const wantsInactive =
    req.query.includeInactive === 'true' ||
    Boolean(req.query.includeInactive) === true;
  const allowInactive = wantsInactive
    ? await canViewInactiveProducts(req.headers.authorization)
    : false;

  const result = await ProductService.getAllProductsFromDB({
    ...req.query,
    includeInactive: allowInactive ? 'true' : undefined,
  });

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Products fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 2.1. Get all products new:
const getAllProductsNew = asyncHandler(async (req, res) => {
  const rawQuery = (req.validateQuery ??
    req.query) as unknown as TGetAllProductQueryType;
  const wantsInactive =
    rawQuery.includeInactive === true ||
    String(rawQuery.includeInactive) === 'true';
  const allowInactive = wantsInactive
    ? await canViewInactiveProducts(req.headers.authorization)
    : false;

  const result = await ProductService.getAllProductsFromDBNew({
    ...rawQuery,
    includeInactive: allowInactive,
    isAdminPanel: allowInactive ? rawQuery.isAdminPanel : false,
  });

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Products fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 3. getAllActiveProducts
const getAllActiveProducts = asyncHandler(async (req, res) => {
  const result = await ProductService.getAllActiveProductsFromDB(req.query);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Active products fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 4. getProduct
const getProduct = asyncHandler(async (req, res) => {
  const allowInactive = await canViewInactiveProducts(
    req.headers.authorization,
  );
  const slug = encodeURI(getParam(req.params.slug));

  const result = allowInactive
    ? await ProductService.getProductBySlugFromDB(slug)
    : await ProductService.getActiveProductBySlugFromDB(slug);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product fetched successfully!',
    data: result,
  });
});

// 4. getActiveProduct
const getActiveProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.getActiveProductBySlugFromDB(
    encodeURI(getParam(req.params.slug)),
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Active product fetched successfully!',
    data: result,
  });
});

// 5. updateProduct
const updateProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.updateProductIntoDB(
    encodeURI(getParam(req.params.slug)),
    req.body,
    req.files,
  );

  if (!result) throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product updated successfully!',
    data: result,
  });
});

// 5. deleteProduct
const deleteProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.deleteProductFromDB(
    encodeURI(getParam(req.params.slug)),
  );

  if (!result) throw new AppError(httpStatus.NOT_FOUND, 'Product not found!');

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product deleted successfully!',
    data: result,
  });
});

// 6. getProductsByCategorySlug
const getProductsByCategorySlug = asyncHandler(async (req, res) => {
  const result = await ProductService.getProductsByCategorySlugFromDB(
    encodeURI(getParam(req.params.slug)),
    req.query,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Products fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 7. getProductsBySubCategorySlug
const getProductsBySubCategorySlug = asyncHandler(async (req, res) => {
  const result = await ProductService.getProductsBySubCategorySlugFromDB(
    encodeURI(getParam(req.params.subCategorySlug)),
    req.query,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Products fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 8. searchProducts
const searchProducts = asyncHandler(async (req, res) => {
  const searchTerm = String(req.query.query || '');

  const limit = (() => {
    const parsed = Number(req.query.limit);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 10;
  })();

  const result = await ProductService.searchProducts(searchTerm, limit);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Search results fetched successfully!',
    data: result,
  });
});

const getProductDetailsForAdmin = asyncHandler(async (req, res) => {
  const result = await ProductService.getProductDetailsForAdmin(
    req.params.id as string,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product details retrieved successfully.',
    data: result,
  });
});

// 9. getTrashProducts (Admin)
const getTrashProducts = asyncHandler(async (req, res) => {
  const result = await ProductService.getTrashProductsFromDB(req.query);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Trash products retrieved successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 10. restoreProduct (Admin)
const restoreProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.restoreProductFromDB(
    req.params.id as string,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product restored successfully!',
    data: result,
  });
});

// 11. forceDeleteProduct (Admin permanent delete)
const forceDeleteProduct = asyncHandler(async (req, res) => {
  const result = await ProductService.forceDeleteProductFromDB(
    req.params.id as string,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Product permanently deleted successfully!',
    data: result,
  });
});

export const ProductController = {
  createProduct,
  getAllProducts,
  getAllActiveProducts,
  getProduct,
  getActiveProduct,
  updateProduct,
  deleteProduct,
  getProductsByCategorySlug,
  getProductsBySubCategorySlug,
  searchProducts,

  // New Apies:
  getAllProductsNew,
  getProductDetailsForAdmin,

  // Trash & Recovery:
  getTrashProducts,
  restoreProduct,
  forceDeleteProduct,
};
