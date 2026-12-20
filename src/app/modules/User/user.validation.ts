import { z } from 'zod';
import {
  isEmailIdentifier,
  isValidBdPhone,
  normalizeEmail,
  normalizePhone,
} from './user.identifier';

// Reusable validators
export const zodEnumFromObject = <T extends Record<string, string>>(obj: T) =>
  z.enum([...Object.values(obj)] as [string, ...string[]]);


// Bangladesh phone: accepts 01XXXXXXXXX / +8801XXXXXXXXX / 8801XXXXXXXXX, normalized to 01XXXXXXXXX
const bdPhoneSchema = (label = 'Phone number') =>
  z
    .string({ error: `${label} is required!` })
    .trim()
    .transform((v) => normalizePhone(v) ?? '')
    .refine((v) => isValidBdPhone(v), {
      message: 'Please enter a valid Bangladesh phone number (e.g. 01XXXXXXXXX).',
    });

// Optional email: empty string / missing means "not provided"
const optionalEmailSchema = z
  .string()
  .trim()
  .optional()
  .transform((v) => normalizeEmail(v))
  .refine((v) => v === undefined || z.string().email().safeParse(v).success, {
    message: 'Invalid email format!',
  });

// identifier = phone OR email (normalized)
const identifierSchema = z
  .string({ error: 'Phone number or email is required!' })
  .trim()
  .min(1, { message: 'Phone number or email is required!' })
  .transform((v) =>
    isEmailIdentifier(v) ? (normalizeEmail(v) ?? '') : (normalizePhone(v) ?? ''),
  )
  .refine(
    (v) =>
      isEmailIdentifier(v)
        ? z.string().email().safeParse(v).success
        : isValidBdPhone(v),
    { message: 'Enter a valid Bangladesh phone number or email!' },
  );

// Bodies accept the new `identifier` key or a legacy key (email / userEmail); controllers read identifier ?? legacy.
const MISSING_IDENTIFIER = {
  message: 'Phone number or email is required!',
  path: ['identifier'],
};

const passwordSchema = (label: string) =>
  z
    .string({ error: `${label} is required!` })
    .trim()
    .min(6, { message: 'Password must be at least 6 characters long.' })
    .max(20, { message: 'Password must be between 6 and 20 characters.' });

// 1. createUserSchema
const createUserSchema = z.object({
  body: z
    .object({
      name: z
        .string({ error: 'Name is required!' })
        .trim()
        .min(3, { message: 'Name must be at least 3 characters long!' }),

      // Phone is mandatory and must be unique (uniqueness enforced in the service + DB index)
      phone: bdPhoneSchema('Phone number'),

      // Email is optional; when given it must be valid (and unique)
      email: optionalEmailSchema,

      password: passwordSchema('Password'),
    })
    .passthrough(),
});

// 2. sendSignupOtpAgainSchema
const sendSignupOtpAgainSchema = z.object({
  body: z
    .object({
      identifier: identifierSchema.optional(),
      userEmail: identifierSchema.optional(), // legacy
    })
    .refine((b) => b.identifier || b.userEmail, MISSING_IDENTIFIER),
});

// 3. verifySignupOtpSchema
const verifySignupOtpSchema = z.object({
  body: z
    .object({
      identifier: identifierSchema.optional(),
      userEmail: identifierSchema.optional(), // legacy

      otp: z
        .string({ error: 'OTP is required!' })
        .trim()
        .regex(/^\d{6}$/, { message: 'OTP must be exactly 6 digits!' }),
    })
    .refine((b) => b.identifier || b.userEmail, MISSING_IDENTIFIER),
});

// 4. signinSchema (phone or email + password)
const signinSchema = z.object({
  body: z
    .object({
      identifier: identifierSchema.optional(),
      email: identifierSchema.optional(), // legacy

      password: passwordSchema('Password'),
    })
    .refine((b) => b.identifier || b.email, MISSING_IDENTIFIER),
});

// 5. updateProfileDataSchema
const updateProfileDataSchema = z.object({
  body: z.object({
    name: z
      .string({ error: 'Name is required!' })
      .trim()
      .min(3, { message: 'Name must be at least 3 characters long!' }),

    phone: bdPhoneSchema('Phone number'),

    // Validates if the string is a valid ISO 8601 date format
    dob: z
      .string({ error: 'Date of birth is required!' })
      .datetime({ message: 'Invalid ISO date format!' })
      .transform((val) => new Date(val)), // Converts the string to a Date object automatically
  }),
});

// 6. changePasswordSchema
const changePasswordSchema = z.object({
  body: z.object({
    oldPassword: passwordSchema('Old password'),

    newPassword: passwordSchema('New password'),
  }),
});

// 7. forgotPasswordSchema
const forgotPasswordSchema = z.object({
  body: z
    .object({
      identifier: identifierSchema.optional(),
      email: identifierSchema.optional(), // legacy
    })
    .refine((b) => b.identifier || b.email, MISSING_IDENTIFIER),
});

// 8. sendForgotPasswordOtpAgainSchema
const sendForgotPasswordOtpAgainSchema = z.object({
  body: z.object({
    token: z.string({ error: 'Token is required!' }),
  }),
});

// 9. verifyOtpForForgotPasswordSchema
const verifyOtpForForgotPasswordSchema = z.object({
  body: z.object({
    token: z.string({ error: 'Token is required!' }),
    otp: z
      .string({ error: 'OTP is required!' })
      .trim()
      .regex(/^\d{6}$/, { message: 'OTP must be exactly 6 digits!' }),
  }),
});

// 10. resetPasswordSchema
const resetPasswordSchema = z.object({
  body: z.object({
    resetPasswordToken: z.string({ error: 'Token is required!' }),

    newPassword: passwordSchema('New password'),
  }),
});

// 11. getNewAccessTokenSchema
const getNewAccessTokenSchema = z.object({
  cookies: z.object({
    refreshToken: z.string({
      error: 'Refresh token is required!',
    }),
  }),
});

// 12. deactivateUserAccountSchema
const deactivateUserAccountSchema = z.object({
  body: z
    .object({
      // optional now: users who signed up with a phone only have no email
      email: optionalEmailSchema,

      password: passwordSchema('Password'),

      deactivationReason: z
        .string({
          error: 'Deactivation reason is required!',
        })
        .min(3, 'Reason must be at least 3 characters!')
        .max(200, 'Reason cannot exceed 200 characters!'),
    })
    .strict(),
});

// 13. adminUpdateUserStatusSchema
const adminUpdateUserStatusSchema = z.object({
  body: z.object({
    isActive: z.boolean({ error: 'isActive is required!' }),
  }),
});

export const UserValidation = {
  createUserSchema,
  sendSignupOtpAgainSchema,
  verifySignupOtpSchema,
  signinSchema,
  updateProfileDataSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  sendForgotPasswordOtpAgainSchema,
  verifyOtpForForgotPasswordSchema,
  resetPasswordSchema,
  getNewAccessTokenSchema,
  deactivateUserAccountSchema,
  adminUpdateUserStatusSchema,
};
