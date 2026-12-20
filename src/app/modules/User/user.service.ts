import z from 'zod';
import httpStatus from 'http-status';
import config from '../../config';
import {
  createAccessToken,
  createRefreshToken,
  deleteImageByUrl,
  generateOtp,
  R2_FOLDERS,
  sendImageToR2,
  verifyToken,
} from '../../lib';
import { AppError, sendOtpEmail, sendOtpSms } from '../../utils';
import {
  identifierFilter,
  normalizeEmail,
  normalizePhone,
} from './user.identifier';
import { IUser } from './user.interface';
import UserModel from './user.model';
import {
  defaultUserImage,
  OTP_EXPIRY_MINUTES,
  ROLE,
  TDeactiveAccountPayload,
} from './user.constant';
import { UserValidation } from './user.validation';
import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken';
import { MulterFile } from '../../lib/upload';
import { PipelineStage } from 'mongoose';

const OTP_COOLDOWN_MS = 60 * 1000;

type TOtpTarget = { name?: string; phone?: string; email?: string };

/**
 * Send one OTP to every channel the user has: SMS to the phone and, when an email exists, an email too.
 * - requirePhone=true  -> the SMS must succeed (signup: phone is the mandatory channel).
 * - requirePhone=false -> the OTP only needs to reach at least one channel (resend, signin, forgot password).
 * The email channel is best-effort whenever the phone channel is available.
 */
const deliverOtp = async (
  target: TOtpTarget,
  otp: string,
  options: { requirePhone?: boolean; subject?: string } = {},
) => {
  const { requirePhone = false, subject } = options;

  const tasks: { channel: 'sms' | 'email'; promise: Promise<unknown> }[] = [];

  if (target.phone) {
    tasks.push({ channel: 'sms', promise: sendOtpSms(target.phone, otp) });
  }
  if (target.email) {
    tasks.push({
      channel: 'email',
      promise: sendOtpEmail({
        email: target.email,
        otp,
        name: target.name,
        ...(subject ? { subject } : {}),
      }),
    });
  }

  if (!tasks.length) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'No phone number or email available to send the OTP!',
    );
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.promise));
  const results = tasks.map((t, i) => ({
    channel: t.channel,
    ok: settled[i].status === 'fulfilled',
    reason: (settled[i] as PromiseRejectedResult).reason as unknown,
  }));

  results
    .filter((r) => !r.ok)
    .forEach((r) =>
      // eslint-disable-next-line no-console
      console.error(`OTP delivery failed via ${r.channel}:`, r.reason),
    );

  const smsFailed = results.some((r) => r.channel === 'sms' && !r.ok);
  const anyOk = results.some((r) => r.ok);

  if (requirePhone && smsFailed) {
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Failed to send OTP to your phone number. Please try again later.',
    );
  }

  if (!anyOk) {
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Failed to send OTP. Please try again later.',
    );
  }

  return {
    sms: results.some((r) => r.channel === 'sms' && r.ok),
    email: results.some((r) => r.channel === 'email' && r.ok),
  };
};

const isDuplicateKeyError = (err: unknown): err is { keyPattern?: object } =>
  (err as { code?: number })?.code === 11000;

const duplicateKeyToAppError = (err: { keyPattern?: object }) => {
  const key = Object.keys(err.keyPattern ?? {})[0];
  if (key === 'phone') {
    return new AppError(httpStatus.CONFLICT, 'Phone number already registered!');
  }
  if (key === 'email') {
    return new AppError(httpStatus.CONFLICT, 'Email already registered!');
  }
  return new AppError(httpStatus.CONFLICT, 'User already exists!');
};

const signupResponse = (user: { phone?: string; email?: string }) => ({
  identifier: user.phone ?? user.email,
  phone: user.phone,
  email: user.email,
  // legacy field for older clients
  userEmail: user.email,
});

// 1. createUserIntoDB
const createUserIntoDB = async (payload: {
  name: string;
  phone: string;
  email?: string;
  password: string;
}) => {
  const phone = normalizePhone(payload.phone);
  const email = normalizeEmail(payload.email);

  if (!phone) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Phone number is required!');
  }

  const [byPhone, byEmail] = await Promise.all([
    UserModel.isUserExistsByIdentifierWithPassword(phone),
    email ? UserModel.isUserExistsByIdentifierWithPassword(email) : null,
  ]);

  // Verified accounts always win: phone and email must each be unique.
  if (byPhone?.isVerifiedByOTP) {
    throw new AppError(httpStatus.CONFLICT, 'Phone number already registered!');
  }
  if (byEmail?.isVerifiedByOTP) {
    throw new AppError(httpStatus.CONFLICT, 'Email already registered!');
  }

  // The phone and the email point to two different (unverified) accounts
  if (byPhone && byEmail && String(byPhone._id) !== String(byEmail._id)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This phone number and email belong to different accounts!',
    );
  }

  const existingUser = byPhone ?? byEmail;

  // Unverified account exists (retry): refresh its details and re-send the OTP
  if (existingUser) {
    const now = new Date();
    const isWithinCooldown =
      existingUser.lastOtpSent &&
      now.getTime() < existingUser.lastOtpSent.getTime() + OTP_COOLDOWN_MS;

    existingUser.name = payload.name || existingUser.name;
    existingUser.phone = phone;
    existingUser.email = email; // setter turns undefined into "no email"
    if (payload.password) existingUser.password = payload.password;

    if (!isWithinCooldown) {
      const otp = generateOtp();
      await deliverOtp(
        { name: existingUser.name, phone, email },
        otp,
        { requirePhone: true },
      );

      existingUser.otp = otp;
      existingUser.otpExpiry = new Date(
        now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000,
      );
      existingUser.lastOtpSent = now;
    }

    try {
      await existingUser.save();
    } catch (err) {
      if (isDuplicateKeyError(err)) throw duplicateKeyToAppError(err);
      throw err;
    }

    return signupResponse(existingUser);
  }

  // Brand new user registration: the phone OTP must be delivered before we create the account
  const otp = generateOtp();
  await deliverOtp({ name: payload.name, phone, email }, otp, {
    requirePhone: true,
  });

  const now = new Date();
  try {
    const newUser = await UserModel.create({
      name: payload.name,
      password: payload.password,
      phone,
      ...(email ? { email } : {}),
      otp,
      otpExpiry: new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000),
      lastOtpSent: now,
      isVerifiedByOTP: false,
    });

    return signupResponse(newUser);
  } catch (err) {
    // two concurrent signups: the unique indexes are the last line of defence
    if (isDuplicateKeyError(err)) throw duplicateKeyToAppError(err);
    throw err;
  }
};

// 2. sendSignupOtpAgainIntoDB
const sendSignupOtpAgainIntoDB = async (identifier: string) => {
  const now = new Date();

  const user = await UserModel.isUserExistsByIdentifierWithPassword(identifier);

  if (!user) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You must sign up first to get an OTP!',
    );
  }

  if (user.isVerifiedByOTP) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This account is already verified!',
    );
  }

  // Prevent resending within 1 minute
  if (
    user.lastOtpSent &&
    now.getTime() < user.lastOtpSent.getTime() + OTP_COOLDOWN_MS
  ) {
    const remainingSeconds = Math.ceil(
      (user.lastOtpSent.getTime() + OTP_COOLDOWN_MS - now.getTime()) / 1000,
    );

    throw new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      `Please wait ${remainingSeconds} seconds before requesting another OTP.`,
    );
  }

  const otp = generateOtp();

  // Send first (phone + email if present), save only if at least one channel worked
  await deliverOtp(
    { name: user.name, phone: user.phone, email: user.email },
    otp,
  );

  await UserModel.updateOne(
    { _id: user._id },
    {
      $set: {
        otp,
        otpExpiry: new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000),
        lastOtpSent: now,
      },
    },
  );

  return signupResponse(user);
};

// 3. verifySignupOtpIntoDB
const verifySignupOtpIntoDB = async (identifier: string, otp: string) => {
  const now = new Date();
  const submittedOtp = otp?.toString()?.trim();

  const user = await UserModel.isUserExistsByIdentifierWithPassword(identifier);

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  // Check if the user is already verified
  if (user.isVerifiedByOTP) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This account is already verified!',
    );
  }

  // Check if OTP is expired
  if (!user.otpExpiry || user.otpExpiry < now) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'OTP has expired. Please request a new one!',
    );
  }

  // If OTP is invalid, throw error
  if (!user.otp || user.otp.toString().trim() !== submittedOtp) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid OTP!');
  }

  // Mark user as verified and delete OTP
  await UserModel.updateOne(
    { _id: user._id },
    {
      $set: { isVerifiedByOTP: true },
      $unset: { otp: 1, otpExpiry: 1 },
    },
  );

  // Prepare user data for token generation
  const accessTokenPayload = {
    _id: user?._id.toString(),
    name: user?.name,
    phone: user?.phone,
    email: user?.email,
    dob: user?.dob,
    image: user?.image || defaultUserImage,
    role: user?.role,
  };

  const refreshTokenPayload = {
    _id: user._id.toString(),
  };

  // tokens
  const accessToken = createAccessToken(accessTokenPayload);
  const refreshToken = createRefreshToken(refreshTokenPayload);

  return {
    accessToken,
    refreshToken,
  };
};

// 4. signinIntoDB (identifier = phone or email)
const signinIntoDB = async (payload: { identifier: string; password: string }) => {
  const user = await UserModel.isUserExistsByIdentifierWithPassword(
    payload.identifier,
  );

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User does not exist!');
  }

  if (!user.isActive) {
    throw new AppError(httpStatus.BAD_REQUEST, 'User is not active!');
  }

  if (!user.isVerifiedByOTP) {
    const now = new Date();
    const isWithinCooldown =
      user.lastOtpSent &&
      now.getTime() < user.lastOtpSent.getTime() + OTP_COOLDOWN_MS;

    // If OTP expired and outside cooldown, send new otp
    if (!isWithinCooldown && (!user.otpExpiry || user.otpExpiry < now)) {
      const otp = generateOtp();
      await deliverOtp(
        { name: user.name, phone: user.phone, email: user.email },
        otp,
      );

      await UserModel.updateOne(
        { _id: user._id },
        {
          $set: {
            otp,
            otpExpiry: new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000),
            lastOtpSent: now,
          },
        },
      );
    }

    throw new AppError(
      httpStatus.BAD_REQUEST,
      user.phone
        ? 'You have an unverified account. Please verify your account with the OTP sent to your phone.'
        : 'You have an unverified account. Please verify your account with the OTP sent to your email.',
      {
        isVerified: false,
        identifier: user.phone ?? user.email,
        phone: user.phone,
        email: user.email,
      },
    );
  }

  // Validate password
  const isPasswordCorrect = await user.isPasswordMatched(payload.password);

  if (!isPasswordCorrect) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid credentials!');
  }

  // Prepare user data for token generation
  const accessTokenPayload = {
    _id: user?._id.toString(),
    name: user?.name,
    email: user?.email,
    phone: user?.phone,
    dob: user?.dob,
    image: user?.image || defaultUserImage,
    role: user?.role,
  };

  const refreshTokenPayload = {
    _id: user._id.toString(),
  };

  // tokens
  const accessToken = createAccessToken(accessTokenPayload);
  const refreshToken = createRefreshToken(refreshTokenPayload);

  return {
    accessToken,
    refreshToken,
  };
};

// 5. updateProfilePhotoIntoDB
const updateProfilePhotoIntoDB = async (
  imageFile: MulterFile | undefined,
  user: IUser,
) => {
  // 1. Validation: Ensure an image file is provided
  if (!imageFile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Image is required!');
  }

  // 2. Upload the new profile photo to Cloudflare R2
  const { secure_url } = await sendImageToR2(imageFile, R2_FOLDERS.USER);

  // 3. Update the user's image URL in the database
  const userNewData = await UserModel.findByIdAndUpdate(
    user._id,
    { image: secure_url },
    { returnDocument: 'after' },
  ).select('name email phone dob image role');

  // 4. Rollback Logic: If DB update fails, delete the newly uploaded image from R2
  if (!userNewData) {
    await deleteImageByUrl(secure_url);
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Failed to update profile photo. Please try again!',
    );
  }

  // 5. Cleanup: Delete the previous image if it exists and is not a default image
  if (user?.image && user.image !== defaultUserImage) {
    await deleteImageByUrl(user.image);
  }

  // 6. Prepare payload and Generate a new Access Token with updated data
  const accessTokenPayload = {
    _id: userNewData?._id.toString(),
    name: userNewData?.name,
    email: userNewData?.email,
    phone: userNewData?.phone,
    dob: userNewData?.dob,
    image: userNewData?.image || defaultUserImage,
    role: userNewData?.role,
  };

  const accessToken = createAccessToken(accessTokenPayload);

  return {
    accessToken,
    // user: accessTokenPayload,
  };
};

// 6. updateProfileDataIntoDB
const updateProfileDataIntoDB = async (
  userData: IUser,
  payload: {
    name: string;
    phone: string;
    dob: Date;
  },
) => {
  const phone = normalizePhone(payload.phone);

  // phone must stay unique across accounts
  if (phone) {
    const phoneOwner = await UserModel.findOne({
      phone,
      _id: { $ne: userData._id },
    }).select('_id');

    if (phoneOwner) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Phone number already registered!',
      );
    }
  }

  let user;
  try {
    user = await UserModel.findByIdAndUpdate(
      userData._id,
      { ...payload, phone },
      { returnDocument: 'after' },
    );
  } catch (err) {
    if (isDuplicateKeyError(err)) throw duplicateKeyToAppError(err);
    throw err;
  }

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  // Prepare user data for tokens
  const accessTokenPayload = {
    _id: user?._id.toString(),
    name: user?.name,
    email: user?.email,
    phone: user?.phone,
    dob: user?.dob,
    image: user?.image || defaultUserImage,
    role: user?.role,
  };

  const accessToken = createAccessToken(accessTokenPayload);

  return {
    accessToken,
    // user: accessTokenPayload,
  };
};

// 7. changePasswordIntoDB
const changePasswordIntoDB = async (
  payload: z.infer<typeof UserValidation.changePasswordSchema.shape.body>,
  userData: IUser,
) => {
  const { oldPassword, newPassword } = payload;

  // select password to use isPasswordMatched method
  const user = await UserModel.findOne({
    _id: userData._id,
    isActive: true,
  }).select('+password');

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not exists!'); // auth middleware already handled all checking
  }

  const isCredentialsCorrect = await user.isPasswordMatched(oldPassword);

  if (!isCredentialsCorrect) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Current password is not correct!',
    );
  }

  if (oldPassword === newPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'New password must be different!',
    );
  }

  user.password = newPassword;
  user.passwordChangedAt = new Date(Date.now() - 5000); // set 5 second before to avoid isJWTIssuedBeforePasswordChanged issue

  await user.save();

  // Prepare user data for tokens
  const accessTokenPayload = {
    _id: user?._id.toString(),
    name: user?.name,
    email: user?.email,
    phone: user?.phone,
    dob: user?.dob,
    image: user?.image || defaultUserImage,
    role: user?.role,
  };

  const accessToken = createAccessToken(accessTokenPayload);

  return {
    accessToken,
    // user: accessTokenPayload,
  };
};

// Forgot-password tokens identify the user by _id (legacy tokens carried only `email`)
const findUserFromOtpToken = async (decoded: JwtPayload) => {
  if (decoded._id) {
    return UserModel.findById(decoded._id as string).select(
      '+otp +otpExpiry +lastOtpSent',
    );
  }
  if (decoded.email) {
    return UserModel.findOne({
      email: normalizeEmail(decoded.email as string),
    }).select('+otp +otpExpiry +lastOtpSent');
  }
  return null;
};

const assertOtpCooldown = (lastOtpSent: Date | undefined, now: Date) => {
  if (lastOtpSent && now.getTime() < lastOtpSent.getTime() + OTP_COOLDOWN_MS) {
    const remainingSeconds = Math.ceil(
      (lastOtpSent.getTime() + OTP_COOLDOWN_MS - now.getTime()) / 1000,
    );

    throw new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      `Please wait ${remainingSeconds} seconds before requesting another OTP.`,
    );
  }
};

const decodeOtpToken = (token: string): JwtPayload => {
  try {
    return jwt.verify(token, config.jwt.otp_secret!, {
      ignoreExpiration: true,
    }) as JwtPayload;
  } catch {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid token!');
  }
};

// 8. forgotPassword 1.(send OTP) — identifier = phone or email
const forgotPassword = async (identifier: string) => {
  const user = await UserModel.findOne({
    ...identifierFilter(identifier),
    isActive: true,
  }).select('+otp +otpExpiry +lastOtpSent');

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  const now = new Date();
  assertOtpCooldown(user.lastOtpSent, now);

  // Generate new OTP and send to phone (and email if the user has one)
  const otp = generateOtp();
  const otpExpiry = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);

  await deliverOtp(
    { name: user.name, phone: user.phone, email: user.email },
    otp,
    { subject: 'Your Password Reset OTP' },
  );

  // Update OTP in DB
  await UserModel.updateOne(
    { _id: user._id },
    {
      $set: {
        otp,
        otpExpiry,
        lastOtpSent: now,
      },
    },
  );

  // Issue token (contains user id)
  const token = jwt.sign({ _id: user._id.toString() }, config.jwt.otp_secret!, {
    expiresIn: config.jwt.otp_secret_expires_in!,
  } as SignOptions);

  return { token };
};

// 9. sendForgotPasswordOtpAgain 2.(send OTP again)
const sendForgotPasswordOtpAgain = async (forgotPassToken: string) => {
  if (!forgotPassToken) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Token is required!');
  }

  const decoded = decodeOtpToken(forgotPassToken);

  if (!decoded._id && !decoded.email) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid token payload!');
  }

  const user = await findUserFromOtpToken(decoded);

  if (!user || !user.isActive) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  const now = new Date();
  assertOtpCooldown(user.lastOtpSent, now);

  // Generate new OTP
  const otp = generateOtp();
  const otpExpiry = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);

  // Send first (phone + email if present)
  await deliverOtp(
    { name: user.name, phone: user.phone, email: user.email },
    otp,
    { subject: 'Your Password Reset OTP' },
  );

  // Update in DB
  await UserModel.updateOne(
    { _id: user._id },
    {
      $set: {
        otp,
        otpExpiry,
        lastOtpSent: now,
      },
    },
  );

  return null;
};

// 10. verifyOtpForForgotPassword 3. (verify OTP)
const verifyOtpForForgotPassword = async (payload: {
  token: string;
  otp: string;
}) => {
  if (!payload?.token) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Token is required!');
  }

  const decoded = decodeOtpToken(payload.token);

  if (!decoded._id && !decoded.email) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid token payload!');
  }

  const user = await findUserFromOtpToken(decoded);

  if (!user || !user.isActive) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  const now = new Date();

  // Check if OTP is expired or not set
  if (!user.otp || !user.otpExpiry || now > user.otpExpiry) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'OTP has expired. Please request a new one!',
    );
  }

  // Check if OTP matches
  const submittedOtp = payload.otp?.toString()?.trim();
  if (user.otp.toString().trim() !== submittedOtp) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid OTP!');
  }

  // Invalidate OTP immediately so it cannot be reused
  await UserModel.updateOne(
    { _id: user._id },
    {
      $unset: { otp: 1, otpExpiry: 1 },
    },
  );

  // OTP verified → issue reset password token
  const resetPasswordToken = jwt.sign(
    {
      _id: user._id.toString(),
      isResetPassword: true,
    },
    config.jwt.otp_secret!,
    { expiresIn: config.jwt.otp_secret_expires_in! } as SignOptions,
  );

  return { resetPasswordToken };
};

// 11. resetPasswordIntoDB 4. (set new password)
const resetPasswordIntoDB = async (
  payload: z.infer<typeof UserValidation.resetPasswordSchema.shape.body>,
) => {
  const { resetPasswordToken, newPassword } = payload;

  if (!resetPasswordToken) {
    throw new AppError(httpStatus.FORBIDDEN, 'Invalid reset password token!');
  }

  const resetPasswordPayload = verifyToken(
    resetPasswordToken,
    config.jwt.otp_secret!,
  ) as unknown as {
    _id?: string;
    email?: string;
    isResetPassword?: boolean;
  };

  if (!resetPasswordPayload?.isResetPassword) {
    throw new AppError(httpStatus.FORBIDDEN, 'Invalid reset password token!');
  }

  const user = resetPasswordPayload._id
    ? await UserModel.findOne({ _id: resetPasswordPayload._id, isActive: true })
    : await UserModel.findOne({
        email: normalizeEmail(resetPasswordPayload.email),
        isActive: true,
      });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  user.password = newPassword;
  await user.save();

  return null;
};

// 12. fetchProfileFromDB
const fetchProfileFromDB = async (user: IUser) => {
  const result = await UserModel.findById(user._id).select(
    'name email phone dob image role',
  );

  return result;
};

// 13. getNewAccessTokenFromServer
const getNewAccessTokenFromServer = async (refreshToken: string) => {
  // checking if the given token is valid
  const decoded = verifyToken(
    refreshToken,
    config.jwt.refresh_secret!,
  ) as unknown as JwtPayload;

  const { _id, email, iat } = decoded;

  // checking if the user is exist (new tokens carry _id, legacy tokens only email)
  const user = _id
    ? await UserModel.findById(_id)
    : email
      ? await UserModel.findOne({ email: normalizeEmail(email as string) })
      : null;

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not exists!');
  }

  if (!user.isActive) {
    throw new AppError(httpStatus.BAD_REQUEST, 'You are not authorized!');
  }

  // no need this part as isDeleted is functioned to hide the soft deleted user
  // if (user.isDeleted) {
  //   throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  // }

  if (!user.isVerifiedByOTP) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  }

  // checking if any hacker using a token even-after the user changed the password
  if (user.passwordChangedAt && user.isJWTIssuedBeforePasswordChanged(iat)) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  }

  // Prepare user data for tokens
  const accessTokenPayload = {
    _id: user?._id.toString(),
    name: user?.name,
    email: user?.email,
    phone: user?.phone,
    dob: user?.dob,
    image: user?.image || defaultUserImage,
    role: user?.role,
  };

  const accessToken = createAccessToken(accessTokenPayload);

  return {
    accessToken,
  };
};

// 14. deactivateAccountIntoDB
const deactivateAccountIntoDB = async (
  payload: TDeactiveAccountPayload,
  user: IUser,
) => {
  const { email, password, deactivationReason } = payload;

  // email is optional (phone-only accounts have none); when sent it must match this account
  const currentUser = await UserModel.findOne({
    _id: user._id,
    ...(email ? { email: normalizeEmail(email) } : {}),
  }).select('+password');

  if (!currentUser) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  const isPasswordCorrect = currentUser.isPasswordMatched(password);

  if (!isPasswordCorrect) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid credentials');
  }

  const result = await UserModel.findByIdAndUpdate(
    user._id,
    {
      $set: {
        isActive: false,
        deactivationReason,
      },
    },
    {
      returnDocument: 'after',
      select: 'email name address isActive deactivationReason',
    },
  );

  return result;
};

// 15. deleteSpecificUserAccountIntoDB
const deleteSpecificUserAccountIntoDB = async (user: IUser) => {
  const result = await UserModel.findByIdAndUpdate(
    user._id,
    {
      $set: {
        isDeleted: true,
      },
    },
    { returnDocument: 'after', select: 'email name address isDeleted' },
  );

  return result;
};

// 16. adminGetAllUsersFromDB (using MongoDB aggregation)
// const adminGetAllUsersFromDB = async (query: Record<string, unknown>) => {
//   const {
//     searchTerm,
//     sort: sortQuery,
//     page: pageQuery,
//     limit: limitQuery,
//     fields: fieldsQuery,
//     ...rawFilters
//   } = query as Record<string, any>;

//   const page = Number(pageQuery) || 1;
//   const limit = Number(limitQuery) || 10;
//   const skip = (page - 1) * limit;

//   // Base match: exclude admins
//   const matchStage: Record<string, unknown> = {
//     role: { $ne: ROLE.ADMIN },
//     ...rawFilters,
//   };

//   const pipeline: any[] = [{ $match: matchStage }];

//   // Search by name, email, phone, address
//   if (searchTerm) {
//     pipeline.push({
//       $match: {
//         $or: [
//           { name: { $regex: searchTerm, $options: 'i' } },
//           { email: { $regex: searchTerm, $options: 'i' } },
//           { phone: { $regex: searchTerm, $options: 'i' } },
//           { address: { $regex: searchTerm, $options: 'i' } },
//         ],
//       },
//     });
//   }

//   // Sort
//   const sortStage: Record<string, 1 | -1> = {};
//   const sortString = (sortQuery as string) || '-createdAt';
//   sortString
//     .split(',')
//     .filter(Boolean)
//     .forEach((field: string) => {
//       if (field.startsWith('-')) {
//         sortStage[field.substring(1)] = -1;
//       } else {
//         sortStage[field] = 1;
//       }
//     });

//   if (Object.keys(sortStage).length) {
//     pipeline.push({ $sort: sortStage });
//   }

//   // Fields selection
//   let projectStage: Record<string, 0 | 1> | null = null;
//   if (fieldsQuery) {
//     const fields = (fieldsQuery as string).split(',').filter(Boolean);
//     if (fields.length) {
//       projectStage = fields.reduce<Record<string, 0 | 1>>((acc, field) => {
//         acc[field] = 1;
//         return acc;
//       }, {});
//     }
//   }

//   const facetPipeline: any = {
//     data: [{ $skip: skip }, { $limit: limit }],
//     meta: [{ $count: 'total' }],
//   };

//   if (projectStage) {
//     facetPipeline.data.unshift({ $project: projectStage });
//   }

//   pipeline.push({ $facet: facetPipeline });

//   const result = await UserModel.aggregate(pipeline);
//   const facetResult = result[0] || { data: [], meta: [] };

//   const total = facetResult.meta[0]?.total || 0;
//   const totalPages = Math.ceil(total / limit) || 1;

//   const meta = {
//     page,
//     limit,
//     total,
//     totalPages,
//   };

//   return { data: facetResult.data, meta };
// };

// 17. adminGetAllUsersFromDB (using MongoDB aggregation)
const adminGetAllUsersFromDB = async (query: Record<string, unknown>) => {
  const {
    searchTerm,
    sort: sortQuery,
    page: pageQuery,
    limit: limitQuery,
    // fields: fieldsQuery,
    ...rawFilters
  } = query as Record<string, unknown>;

  if (rawFilters.isActive !== undefined) {
    rawFilters.isActive =
      rawFilters.isActive === 'true' || rawFilters.isActive === true;
  }

  const page = Number(pageQuery) || 1;
  const limit = Number(limitQuery) || 10;
  const skip = (page - 1) * limit;

  // Base match: exclude admins and super admins
  const matchStage: Record<string, unknown> = {
    role: { $nin: [ROLE.ADMIN, ROLE.SUPER_ADMIN] },
    ...rawFilters,
  };

  const pipeline: PipelineStage[] = [{ $match: matchStage }];

  // Search by name, email, phone
  if (searchTerm) {
    pipeline.push({
      $match: {
        $or: [
          { name: { $regex: searchTerm, $options: 'i' } },
          { email: { $regex: searchTerm, $options: 'i' } },
          { phone: { $regex: searchTerm, $options: 'i' } },
          // { address: { $regex: searchTerm, $options: 'i' } },
        ],
      },
    });
  }

  // Sort
  const sortStage: Record<string, 1 | -1> = {};
  const sortString = (sortQuery as string) || '-createdAt';
  sortString
    .split(',')
    .filter(Boolean)
    .forEach((field: string) => {
      if (field.startsWith('-')) {
        sortStage[field.substring(1)] = -1;
      } else {
        sortStage[field] = 1;
      }
    });

  if (Object.keys(sortStage).length) {
    pipeline.push({ $sort: sortStage });
  }

  // Fields selection
  // let projectStage: Record<string, 0 | 1> | null = null;
  // if (fieldsQuery) {
  //   const fields = (fieldsQuery as string).split(',').filter(Boolean);
  //   if (fields.length) {
  //     projectStage = fields.reduce<Record<string, 0 | 1>>((acc, field) => {
  //       acc[field] = 1;
  //       return acc;
  //     }, {});
  //   }
  // } else {
  // By default, exclude password from results
  // projectStage = {
  //   password: 0,
  //   otp: 0,
  //   otpExpiry: 0,
  //   // isVerifiedByOTP: 0,
  //   // isActive: 0,
  //   // isDeleted: 0,
  //   // deactivationReason: 0,
  //   // passwordChangedAt: 0,
  //   // role: 0,
  //   // createdAt: 0,
  //   // updatedAt: 0,
  // };
  // }

  const facetPipeline: Record<string, PipelineStage.FacetPipelineStage[]> = {
    data: [{ $skip: skip }, { $limit: limit }],
    meta: [{ $count: 'total' }],
  };

  // if (projectStage) {
  //   facetPipeline.data.unshift({ $project: projectStage });
  // }

  pipeline.push({ $facet: facetPipeline });

  const result = await UserModel.aggregate(pipeline);
  const facetResult = result[0] || { data: [], meta: [] };

  const total = facetResult.meta[0]?.total || 0;
  const totalPages = Math.ceil(total / limit) || 1;

  const meta = {
    page,
    limit,
    total,
    totalPages,
  };

  return { data: facetResult.data, meta };
};

// 18. adminUpdateUserStatusIntoDB (activate/deactivate user)
const adminUpdateUserStatusIntoDB = async (
  userId: string,
  isActive: boolean,
) => {
  const user = await UserModel.findOneAndUpdate(
    { _id: userId, role: { $nin: [ROLE.ADMIN, ROLE.SUPER_ADMIN] } },
    { isActive },
    { returnDocument: 'after', runValidators: true },
  ).select('name email phone image isActive isDeleted createdAt updatedAt');

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  return null;
};

// 19. adminDeleteUserIntoDB (soft delete)
const adminDeleteUserIntoDB = async (userId: string) => {
  const user = await UserModel.findOneAndUpdate(
    { _id: userId, role: { $nin: [ROLE.ADMIN, ROLE.SUPER_ADMIN] } },
    { isDeleted: true, isActive: false },
    { returnDocument: 'after', runValidators: true },
  ).select('name email phone image isActive isDeleted createdAt updatedAt');

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found!');
  }

  return null;
};

// 20. adminGetAllMetaDataFromDB (dashboard meta aggregation)
// const adminGetAllMetaDataFromDB = async () => {
//   const [
//     totalBooks,
//     totalOrders,
//     orderStats,
//     userGrowthRaw,
//     revenueSeriesRaw,
//     pendingOrders,
//   ] = await Promise.all([
//     BookModel.countDocuments({}),
//     OrderModel.countDocuments({}),
//     OrderModel.aggregate([
//       {
//         $match: {
//           paymentStatus: 'Paid',
//         },
//       },
//       {
//         $group: {
//           _id: null,
//           totalRevenue: { $sum: '$finalAmount' },
//           totalPaidOrders: { $sum: 1 },
//           customers: { $addToSet: '$user' },
//         },
//       },
//       {
//         $project: {
//           _id: 0,
//           totalRevenue: 1,
//           totalPaidOrders: 1,
//           activeCustomers: { $size: '$customers' },
//         },
//       },
//     ]),
//     UserModel.aggregate([
//       {
//         $group: {
//           _id: {
//             year: { $year: '$createdAt' },
//             month: { $month: '$createdAt' },
//           },
//           users: { $sum: 1 },
//         },
//       },
//       {
//         $sort: { '_id.year': 1, '_id.month': 1 },
//       },
//     ]),
//     OrderModel.aggregate([
//       {
//         $match: {
//           paymentStatus: 'Paid',
//         },
//       },
//       {
//         $group: {
//           _id: {
//             year: { $year: '$createdAt' },
//             month: { $month: '$createdAt' },
//           },
//           income: { $sum: '$finalAmount' },
//         },
//       },
//       {
//         $sort: { '_id.year': 1, '_id.month': 1 },
//       },
//     ]),
//     OrderModel.aggregate([
//       {
//         $match: {
//           deliveryStatus: { $ne: 'Delivered' },
//           isDeleted: { $ne: true },
//         },
//       },
//       {
//         $sort: { createdAt: -1 },
//       },
//       // {
//       //   $limit: 4,
//       // },
//       {
//         $lookup: {
//           from: 'users',
//           localField: 'user',
//           foreignField: '_id',
//           as: 'user',
//         },
//       },
//       {
//         $unwind: '$user',
//       },
//       {
//         $lookup: {
//           from: 'books',
//           localField: 'books.book',
//           foreignField: '_id',
//           as: 'bookDetails',
//         },
//       },
//       {
//         $addFields: {
//           books: {
//             $map: {
//               input: '$books',
//               as: 'orderBook',
//               in: {
//                 quantity: '$$orderBook.quantity',
//                 unitPrice: '$$orderBook.unitPrice',
//                 book: {
//                   $arrayElemAt: [
//                     {
//                       $filter: {
//                         input: '$bookDetails',
//                         as: 'b',
//                         cond: { $eq: ['$$b._id', '$$orderBook.book'] },
//                       },
//                     },
//                     0,
//                   ],
//                 },
//               },
//             },
//           },
//         },
//       },
//       {
//         $project: {
//           bookDetails: 0,

//           // user sanitization
//           'user.password': 0,
//           'user.otp': 0,
//           'user.otpExpiry': 0,
//           'user.passwordChangedAt': 0,
//           'user.isDeleted': 0,
//           'user.deactivationReason': 0,
//           // 'user.isActive': 0,
//           // 'user.isVerifiedByOTP': 0,
//           'user.role': 0,
//           'user.createdAt': 0,
//           'user.updatedAt': 0,

//           // order-level meta in pendingOrders
//           isDeleted: 0,
//           createdAt: 0,
//           updatedAt: 0,

//           // book-level meta inside each order
//           'books.book.isActive': 0,
//           'books.book.createdAt': 0,
//           'books.book.updatedAt': 0,
//         },
//       },
//     ]),
//   ]);

//   const statsSummary = {
//     totalBooks,
//     totalOrders,
//     totalRevenue: orderStats[0]?.totalRevenue || 0,
//     activeCustomers: orderStats[0]?.activeCustomers || 0,
//   };

//   const MONTH_LABELS = [
//     'Jan',
//     'Feb',
//     'Mar',
//     'Apr',
//     'May',
//     'Jun',
//     'Jul',
//     'Aug',
//     'Sep',
//     'Oct',
//     'Nov',
//     'Dec',
//   ];

//   const userGrowthSeries = userGrowthRaw.reduce(
//     (
//       acc: { year: number; data: { month: string; users: number }[] }[],
//       item: any,
//     ) => {
//       const year = item._id.year as number;
//       const monthIndex = (item._id.month as number) - 1;
//       const monthLabel = MONTH_LABELS[monthIndex] || `${item._id.month}`;
//       const existingYear = acc.find((y) => y.year === year);

//       if (existingYear) {
//         existingYear.data.push({ month: monthLabel, users: item.users });
//       } else {
//         acc.push({ year, data: [{ month: monthLabel, users: item.users }] });
//       }

//       return acc;
//     },
//     [],
//   );

//   const revenueSeriesMap = revenueSeriesRaw.reduce(
//     (acc: Record<number, { month: string; income: number }[]>, item: any) => {
//       const year = item._id.year as number;
//       const monthIndex = (item._id.month as number) - 1;
//       const monthLabel = MONTH_LABELS[monthIndex] || `${item._id.month}`;

//       if (!acc[year]) {
//         acc[year] = [];
//       }

//       acc[year].push({ month: monthLabel, income: item.income });
//       return acc;
//     },
//     {},
//   );

//   const revenueSeries = Object.entries(revenueSeriesMap).map(
//     ([yearStr, data]) => {
//       const year = Number(yearStr);
//       const yearlyTotal = (data as any).reduce(
//         (sum: any, entry: any) => sum + entry.income,
//         0,
//       );
//       return {
//         year,
//         data,
//         yearlyTotal,
//       };
//     },
//   );

//   return {
//     stats: statsSummary,
//     userGrowthSeries,
//     revenueSeries,
//     pendingOrders,
//   };
// };

// 20. getAllUserFromDB
// const getAllUserFromDB = async (query: Record<string, unknown>) => {
//   const {
//     searchTerm,
//     sort: sortQuery,
//     page: pageQuery,
//     limit: limitQuery,
//     // fields: fieldsQuery,
//     ...rawFilters
//   } = query as Record<string, any>;

//   const page = Number(pageQuery) || 1;
//   const limit = Number(limitQuery) || 10;
//   const skip = (page - 1) * limit;

//   const pipeline: any[] = [{ $match: rawFilters }];

//   // Search by name, email, phone
//   if (searchTerm) {
//     pipeline.push({
//       $match: {
//         $or: [
//           { name: { $regex: searchTerm, $options: 'i' } },
//           { email: { $regex: searchTerm, $options: 'i' } },
//           { phone: { $regex: searchTerm, $options: 'i' } },
//           // { address: { $regex: searchTerm, $options: 'i' } },
//         ],
//       },
//     });
//   }

//   // Sort
//   const sortStage: Record<string, 1 | -1> = {};
//   const sortString = (sortQuery as string) || '-createdAt';
//   sortString
//     .split(',')
//     .filter(Boolean)
//     .forEach((field: string) => {
//       if (field.startsWith('-')) {
//         sortStage[field.substring(1)] = -1;
//       } else {
//         sortStage[field] = 1;
//       }
//     });

//   if (Object.keys(sortStage).length) {
//     pipeline.push({ $sort: sortStage });
//   }

//   // Fields selection
//   // let projectStage: Record<string, 0 | 1> | null = null;
//   // if (fieldsQuery) {
//   //   const fields = (fieldsQuery as string).split(',').filter(Boolean);
//   //   if (fields.length) {
//   //     projectStage = fields.reduce<Record<string, 0 | 1>>((acc, field) => {
//   //       acc[field] = 1;
//   //       return acc;
//   //     }, {});
//   //   }
//   // } else {
//   // By default, exclude password from results
//   // projectStage = {
//   //   password: 0,
//   //   otp: 0,
//   //   otpExpiry: 0,
//   //   // isVerifiedByOTP: 0,
//   //   // isActive: 0,
//   //   // isDeleted: 0,
//   //   // deactivationReason: 0,
//   //   // passwordChangedAt: 0,
//   //   // role: 0,
//   //   // createdAt: 0,
//   //   // updatedAt: 0,
//   // };
//   // }

//   const facetPipeline: any = {
//     data: [{ $skip: skip }, { $limit: limit }],
//     meta: [{ $count: 'total' }],
//   };

//   // if (projectStage) {
//   //   facetPipeline.data.unshift({ $project: projectStage });
//   // }

//   pipeline.push({ $facet: facetPipeline });

//   const result = await UserModel.aggregate(pipeline);
//   const facetResult = result[0] || { data: [], meta: [] };

//   const total = facetResult.meta[0]?.total || 0;
//   const totalPages = Math.ceil(total / limit) || 1;

//   const meta = {
//     page,
//     limit,
//     total,
//     totalPages,
//   };

//   return { data: facetResult.data, meta };
// };

export const UserService = {
  createUserIntoDB,
  sendSignupOtpAgainIntoDB,
  verifySignupOtpIntoDB,
  signinIntoDB,
  updateProfilePhotoIntoDB,
  updateProfileDataIntoDB,
  changePasswordIntoDB,
  forgotPassword,
  sendForgotPasswordOtpAgain,
  verifyOtpForForgotPassword,
  resetPasswordIntoDB,
  fetchProfileFromDB,
  getNewAccessTokenFromServer,
  deactivateAccountIntoDB,
  deleteSpecificUserAccountIntoDB,
  adminGetAllUsersFromDB,
  adminUpdateUserStatusIntoDB,
  adminDeleteUserIntoDB,
  // adminGetAllMetaDataFromDB,
  // getAllUserFromDB,
};
