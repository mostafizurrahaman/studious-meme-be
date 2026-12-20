// Helpers for the "phone is mandatory, email is optional" identity model.

export const BD_PHONE_REGEX = /^01[3-9]\d{8}$/;

/**
 * Normalize any Bangladesh phone input (+8801…, 8801…, 01…, with spaces/dashes)
 * to the local format 01XXXXXXXXX. Returns undefined for empty / "N/A" input.
 * Values that cannot be normalized are returned digits-only so validation can reject them.
 */
export const normalizePhone = (raw?: string | null): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'N/A') return undefined;

  let digits = trimmed.replace(/\D/g, '');
  if (digits.startsWith('880')) digits = digits.slice(2);
  if (/^1\d{9}$/.test(digits)) digits = `0${digits}`;
  return digits || undefined;
};

export const normalizeEmail = (raw?: string | null): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const email = raw.trim().toLowerCase();
  return email || undefined;
};

export const isValidBdPhone = (phone?: string | null): boolean =>
  !!phone && BD_PHONE_REGEX.test(phone);

export const isEmailIdentifier = (identifier: string): boolean =>
  identifier.includes('@');

/** Build a mongo filter for an identifier that is either an email or a phone number. */
export const identifierFilter = (
  identifier: string,
): { email: string } | { phone: string } => {
  if (isEmailIdentifier(identifier)) {
    return { email: normalizeEmail(identifier) ?? '' };
  }
  return { phone: normalizePhone(identifier) ?? '' };
};

/** Mask a phone for UI/messages: 01712****98 */
export const maskPhone = (phone?: string): string =>
  phone && phone.length >= 6
    ? `${phone.slice(0, 4)}****${phone.slice(-2)}`
    : (phone ?? '');
