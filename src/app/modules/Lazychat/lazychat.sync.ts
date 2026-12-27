/* eslint-disable no-console */
import config from '../../config';
import { ProductModel } from '../Product/product.model';
import {
  SYNC_DEBOUNCE_MS,
  SYNC_REQUEST_TIMEOUT_MS,
  SYNC_RETRY_DELAYS_MS,
} from './lazychat.constant';
import { LazychatService } from './lazychat.service';

/**
 * Live updates (us -> Lazychat).
 *
 * - Fire-and-forget: a Lazychat failure must never break the website's own save.
 * - Disabled (no-op) unless the LAZYCHAT_* env vars are set, so local/dev never calls Lazychat.
 * - Debounced per product and retried with backoff. Retries are in-memory: they are lost
 *   if the process restarts (an outbox collection can replace this later).
 */

type TSyncKind = 'change' | 'delete';

const pending = new Map<string, NodeJS.Timeout>();

const endpointFor = (kind: TSyncKind) =>
  kind === 'change'
    ? {
        url: config.lazychat.product_change_url,
        token: config.lazychat.product_change_token,
      }
    : {
        url: config.lazychat.product_delete_url,
        token: config.lazychat.product_delete_token,
      };

export const isLazychatSyncEnabled = (kind: TSyncKind) => {
  const { url, token } = endpointFor(kind);
  return Boolean(url && token);
};

const post = async (kind: TSyncKind, body: unknown) => {
  const { url, token } = endpointFor(kind);

  const response = await fetch(url as string, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SYNC_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Lazychat responded ${response.status}`);
  }
};

const buildBody = async (kind: TSyncKind, productId: string) => {
  if (kind === 'delete') return { product_id: productId };

  // Re-read after the DB write so the payload is the committed state.
  return LazychatService.getProductById(productId);
};

const deliver = async (kind: TSyncKind, productId: string) => {
  for (let attempt = 0; attempt <= SYNC_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const body = await buildBody(kind, productId);
      if (!body) return; // product vanished meanwhile: nothing to send

      await post(kind, body);
      return;
    } catch (error) {
      const delay = SYNC_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        console.error(
          `[Lazychat] ${kind} ${productId} failed, giving up:`,
          (error as Error).message,
        );
        return;
      }
      await new Promise(resolve => setTimeout(resolve, delay).unref());
    }
  }
};

const schedule = (kind: TSyncKind, productId: string) => {
  if (!isLazychatSyncEnabled(kind)) return;

  const key = `${kind}:${productId}`;
  const existing = pending.get(key);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    pending.delete(key);
    void deliver(kind, productId).catch(error =>
      console.error('[Lazychat] unexpected sync error:', error),
    );
  }, SYNC_DEBOUNCE_MS);
  timer.unref();
  pending.set(key, timer);
};

/** Product created, changed or restored. Never throws. */
export const notifyProductChanged = (productId: unknown) => {
  try {
    schedule('change', String(productId));
  } catch (error) {
    console.error('[Lazychat] notifyProductChanged failed:', error);
  }
};

/** Product deleted (moved to trash). Never throws. */
export const notifyProductDeleted = (productId: unknown) => {
  try {
    // a pending "change" for a deleted product is pointless
    const pendingChange = pending.get(`change:${String(productId)}`);
    if (pendingChange) {
      clearTimeout(pendingChange);
      pending.delete(`change:${String(productId)}`);
    }
    schedule('delete', String(productId));
  } catch (error) {
    console.error('[Lazychat] notifyProductDeleted failed:', error);
  }
};

/** Used by order stock changes, which only know the SKU. Never throws. */
export const notifyProductChangedBySku = (sku: string) => {
  if (!isLazychatSyncEnabled('change')) return;

  void ProductModel.findOne({ sku })
    .select('_id')
    .lean()
    .then(doc => {
      if (doc) notifyProductChanged(doc._id);
    })
    .catch(error =>
      console.error('[Lazychat] notifyProductChangedBySku failed:', error),
    );
};
