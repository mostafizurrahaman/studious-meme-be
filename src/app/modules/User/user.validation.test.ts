import { describe, it, expect } from 'vitest';
import { UserValidation } from './user.validation';

describe('User Validation - Critical Paths', () => {
  describe('createUserSchema (Signup)', () => {
    it('should validate valid user data', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          email: 'john@example.com',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should reject invalid email', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          email: 'invalid-email',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject short password', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          email: 'john@example.com',
          password: '123',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject short name', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'Jo',
          phone: '01712345678',
          email: 'john@example.com',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should convert email to lowercase', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          email: 'JOHN@EXAMPLE.COM',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.body.email).toBe('john@example.com');
      }
    });

    it('should require a phone number', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: { name: 'John Doe', password: 'Password123!' },
      });
      expect(result.success).toBe(false);
    });

    it('should allow signup without an email (email is optional)', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          password: 'Password123!',
        },
      });
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.body.email).toBeUndefined();
    });

    it('should treat an empty email string as not provided', () => {
      const result = UserValidation.createUserSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01712345678',
          email: '   ',
          password: 'Password123!',
        },
      });
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.body.email).toBeUndefined();
    });

    it('should normalize +880 / 880 phone formats to 01XXXXXXXXX', () => {
      for (const raw of ['+8801712345678', '8801712345678', '017-1234 5678']) {
        const result = UserValidation.createUserSchema.safeParse({
          body: { name: 'John Doe', phone: raw, password: 'Password123!' },
        });
        expect(result.success).toBe(true);
        if (result.success) expect(result.data.body.phone).toBe('01712345678');
      }
    });

    it('should reject an invalid phone number', () => {
      for (const raw of ['abc', '12345', '01212345678', '0171234567']) {
        const result = UserValidation.createUserSchema.safeParse({
          body: { name: 'John Doe', phone: raw, password: 'Password123!' },
        });
        expect(result.success).toBe(false);
      }
    });
  });

  describe('signinSchema', () => {
    it('should validate valid signin data', () => {
      const result = UserValidation.signinSchema.safeParse({
        body: {
          email: 'john@example.com',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should accept a phone number as the signin identifier', () => {
      const result = UserValidation.signinSchema.safeParse({
        body: { identifier: '+8801712345678', password: 'Password123!' },
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.body.identifier).toBe('01712345678');
    });

    it('should reject signin without any identifier', () => {
      const result = UserValidation.signinSchema.safeParse({
        body: { password: 'Password123!' },
      });

      expect(result.success).toBe(false);
    });

    it('should reject invalid email in signin', () => {
      const result = UserValidation.signinSchema.safeParse({
        body: {
          email: 'invalid',
          password: 'Password123!',
        },
      });

      expect(result.success).toBe(false);
    });
  });

  describe('changePasswordSchema', () => {
    it('should validate valid password change', () => {
      const result = UserValidation.changePasswordSchema.safeParse({
        body: {
          oldPassword: 'OldPass123!',
          newPassword: 'NewPass123!',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should reject short new password', () => {
      const result = UserValidation.changePasswordSchema.safeParse({
        body: {
          oldPassword: 'OldPass123!',
          newPassword: '123',
        },
      });

      expect(result.success).toBe(false);
    });
  });

  describe('forgotPasswordSchema', () => {
    it('should validate valid email', () => {
      const result = UserValidation.forgotPasswordSchema.safeParse({
        body: {
          email: 'john@example.com',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should reject invalid email', () => {
      const result = UserValidation.forgotPasswordSchema.safeParse({
        body: {
          email: 'invalid-email',
        },
      });

      expect(result.success).toBe(false);
    });
  });

  describe('verifySignupOtpSchema', () => {
    it('should accept a phone identifier', () => {
      const result = UserValidation.verifySignupOtpSchema.safeParse({
        body: { identifier: '01712345678', otp: '123456' },
      });

      expect(result.success).toBe(true);
    });

    it('should validate valid OTP data', () => {
      const result = UserValidation.verifySignupOtpSchema.safeParse({
        body: {
          userEmail: 'john@example.com',
          otp: '123456',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should reject OTP longer than 6 digits', () => {
      const result = UserValidation.verifySignupOtpSchema.safeParse({
        body: {
          userEmail: 'john@example.com',
          otp: '1234567',
        },
      });

      expect(result.success).toBe(false);
    });
  });

  describe('updateProfileDataSchema', () => {
    it('should validate valid profile data', () => {
      const result = UserValidation.updateProfileDataSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: '01700000000',
          dob: '1990-01-01T00:00:00.000Z',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should reject invalid phone number', () => {
      const result = UserValidation.updateProfileDataSchema.safeParse({
        body: {
          name: 'John Doe',
          phone: 'abc',
          dob: '1990-01-01T00:00:00.000Z',
        },
      });

      expect(result.success).toBe(false);
    });
  });
});
