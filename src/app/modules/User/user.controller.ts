import httpStatus from 'http-status';
import { JwtPayload } from 'jsonwebtoken';
import { AppError, asyncHandler } from '../../utils';
import { UserService } from './user.service';
import { sendResponse } from '../../utils';
import { OTP_EXPIRY_MINUTES } from './user.constant';
import { AuditLogService } from '../AuditLog/auditLog.service';
import { verifyToken } from '../../lib';
import config from '../../config';


const getSingleParam = (value: string | string[]) =>
  Array.isArray(value) ? value[0] : value;

// 1. createUser
const createUser = asyncHandler(async (req, res) => {
  const result = await UserService.createUserIntoDB(req.body);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: `OTP sent to your phone number${req.body.email ? ' and email' : ''}, verify your account in ${OTP_EXPIRY_MINUTES} minutes!`,
    data: result,
  });
});

// 2. sendSignupOtpAgain
const sendSignupOtpAgain = asyncHandler(async (req, res) => {
  const identifier = req.body.identifier ?? req.body.userEmail;
  const result = await UserService.sendSignupOtpAgainIntoDB(identifier);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: `OTP sent again successfully, verify in ${OTP_EXPIRY_MINUTES} minutes!`,
    data: result,
  });
});

// 3. verifySignupOtp
const verifySignupOtp = asyncHandler(async (req, res) => {
  const identifier = req.body.identifier ?? req.body.userEmail;
  const otp = req.body.otp;
  const result = await UserService.verifySignupOtpIntoDB(identifier, otp);

  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    message: 'OTP verified successfully!',
    data: result,
  });
});

// 4. signin
const signin = asyncHandler(async (req, res) => {
  const result = await UserService.signinIntoDB({
    identifier: req.body.identifier ?? req.body.email,
    password: req.body.password,
  });

  // Audit log for Admin and Super Admin login
  try {
    if (result.accessToken && config.jwt.access_secret) {
      const decoded = verifyToken(
        result.accessToken,
        config.jwt.access_secret,
      ) as JwtPayload;

      if (decoded && ['ADMIN', 'SUPER_ADMIN'].includes(decoded.role)) {
        const clientIp =
          (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
          req.socket.remoteAddress ||
          req.ip ||
          'unknown';

        void AuditLogService.recordAuditLog({
          user: decoded._id,
          userName: decoded.name || 'Admin User',
          userEmail:
            decoded.email ||
            (req.body.identifier ?? req.body.email) ||
            'unknown@admin.com',
          userRole: decoded.role,
          userImage: decoded.image,
          action: 'LOGIN',
          module: 'AUTH',
          description: `${decoded.name || 'Admin'} [${decoded.role}] logged into the platform`,
          method: 'POST',
          path: req.originalUrl || req.url,
          statusCode: httpStatus.OK,
          ipAddress: clientIp,
          userAgent: (req.headers['user-agent'] as string) || 'unknown',
          timestamp: new Date(),
        });
      }
    }
  } catch {
    // Non-blocking
  }

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Signin successful!',
    data: result,
  });
});


// 5. updateProfilePhoto
const updateProfilePhoto = asyncHandler(async (req, res) => {
  const result = await UserService.updateProfilePhotoIntoDB(req.file, req.user);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Photo updated successfully!',
    data: result,
  });
});

// 6. updateProfileData
const updateProfileData = asyncHandler(async (req, res) => {
  const result = await UserService.updateProfileDataIntoDB(req.user, req.body);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Data updated successfully!',
    data: result,
  });
});

// 7. changePassword
const changePassword = asyncHandler(async (req, res) => {
  const result = await UserService.changePasswordIntoDB(req.body, req.user);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Password changed successfully!',
    data: result,
  });
});

// 8. forgotPassword
const forgotPassword = asyncHandler(async (req, res) => {
  const identifier = req.body.identifier ?? req.body.email;
  const result = await UserService.forgotPassword(identifier);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message:
      'OTP sent to your phone (and email, if you added one). Please check your spam or junk folder too!',
    data: result,
  });
});

// 9. sendForgotPasswordOtpAgain
const sendForgotPasswordOtpAgain = asyncHandler(async (req, res) => {
  const token = req.body.token;
  const result = await UserService.sendForgotPasswordOtpAgain(token);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'OTP sent again. Please check your spam or junk folder too!',
    data: result,
  });
});

// 10. verifyOtpForForgotPassword
const verifyOtpForForgotPassword = asyncHandler(async (req, res) => {
  const result = await UserService.verifyOtpForForgotPassword(req.body);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'OTP verified successfully!',
    data: result,
  });
});

// 11. resetPassword
const resetPassword = asyncHandler(async (req, res) => {
  const result = await UserService.resetPasswordIntoDB(req.body);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Password has been reset successfully!',
    data: result,
  });
});

// 12. fetchProfile
const fetchProfile = asyncHandler(async (req, res) => {
  const result = await UserService.fetchProfileFromDB(req.user);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Profile data retrieved successfully!',
    data: result,
  });
});

// 13. getNewAccessToken
const getNewAccessToken = asyncHandler(async (req, res) => {
  const refreshToken = req.headers.authorization?.replace('Bearer ', '');

  if (!refreshToken) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Refresh token is required!');
  }

  const result = await UserService.getNewAccessTokenFromServer(refreshToken);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Access token given successfully!',
    data: result,
  });
});

// 14. deactivateUserAccount
const deactivateUserAccount = asyncHandler(async (req, res) => {
  const result = await UserService.deactivateAccountIntoDB(req.body, req.user);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Account deactivated successfully!',
    data: result,
  });
});

// 15. deleteSpecificAccount
const deleteSpecificUserAccount = asyncHandler(async (req, res) => {
  const result = await UserService.deleteSpecificUserAccountIntoDB(req.user);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Account deleted successfully!',
    data: result,
  });
});

// 16. adminGetAllUsers
const adminGetAllUsers = asyncHandler(async (req, res) => {
  const result = await UserService.adminGetAllUsersFromDB(req.query);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'Users fetched successfully!',
    data: result.data,
    meta: result.meta,
  });
});

// 17. adminUpdateUserStatus
const adminUpdateUserStatus = asyncHandler(async (req, res) => {
  const result = await UserService.adminUpdateUserStatusIntoDB(
    getSingleParam(req.params.userId),
    req.body.isActive,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: `User ${req.body.isActive ? 'unblocked' : 'blocked'} successfully!`,
    data: result,
  });
});

// 18. adminDeleteUser
const adminDeleteUser = asyncHandler(async (req, res) => {
  const result = await UserService.adminDeleteUserIntoDB(
    getSingleParam(req.params.userId),
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    message: 'User deleted successfully!',
    data: result,
  });
});

// 17. adminGetAllMetaData
// const adminGetAllMetaData = asyncHandler(async (req, res) => {
//   const result = await UserService.adminGetAllMetaDataFromDB();

//   sendResponse(res, {
//     statusCode: httpStatus.OK,
//     message: 'Dashboard data retrieved successfully!',
//     data: result,
//   });
// });

// 18. getAllUser
// const getAllUser = asyncHandler(async (req, res) => {
//   const result = await UserService.getAllUserFromDB(req.query);

//   sendResponse(res, {
//     statusCode: httpStatus.OK,
//     message: 'Users retrieved successfully!',
//     data: result.data,
//     meta: result.meta,
//   });
// });

export const UserController = {
  createUser,
  sendSignupOtpAgain,
  verifySignupOtp,
  signin,
  updateProfilePhoto,
  updateProfileData,
  changePassword,
  forgotPassword,
  sendForgotPasswordOtpAgain,
  verifyOtpForForgotPassword,
  resetPassword,
  fetchProfile,
  getNewAccessToken,
  deactivateUserAccount,
  deleteSpecificUserAccount,
  adminGetAllUsers,
  adminUpdateUserStatus,
  adminDeleteUser,
  // adminGetAllMetaData,
  // getAllUser,
};
