export const LAZYCHAT_DOMAIN_HEADER = 'x-lazychat-domain';
export const LAZYCHAT_DOMAIN_VALUE = 'lazychat.io';

export const DEFAULT_PER_PAGE = 50;
export const MAX_PER_PAGE = 100;

// Live-update delivery
export const SYNC_DEBOUNCE_MS = 3_000;
export const SYNC_RETRY_DELAYS_MS = [2_000, 10_000, 60_000] as const;
export const SYNC_REQUEST_TIMEOUT_MS = 10_000;
