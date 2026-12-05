import { createHash } from 'node:crypto';
import { insert, select, update } from '@evershop/postgres-query-builder';
import { debug, error } from '../../../lib/log/logger.js';
import { pool } from '../../../lib/postgres/connection.js';
import { verifyCartRecoveryToken } from './cartRecoveryToken.js';

/**
 * Durable state for one signed cart-recovery link.
 *
 * The JWT remains the bearer secret in the email and carries only `cart_id`
 * and expiry. The row keyed by a SHA-256 hash of the complete token is the
 * processing record that makes the link one-confirmation and revocable:
 *
 * - `active`: the link may present the confirmation page and be confirmed.
 * - `confirmed`: the first successful Restore confirmation consumed it.
 * - `revoked`: a merchant/operator or the `order_placed` subscriber canceled it.
 *
 * Links created before this table existed (or rows in a fake/test database
 * that has not seeded it) are treated as legacy bearer links: the cart state
 * checks in `cartRecovery.ts` still enforce one restore.
 */
export type CartRecoveryLinkStatus = 'active' | 'confirmed' | 'revoked';

export interface CartRecoveryLinkRow {
  cart_recovery_link_id: number;
  uuid: string;
  cart_id: number;
  token_hash: string;
  status: CartRecoveryLinkStatus;
  expires_at: Date | string;
  first_opened_at: Date | string | null;
  opened_count: number;
  confirmed_at: Date | string | null;
  confirmed_session_id: string | null;
  confirmed_customer_id: number | null;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
  revoked_by: string | null;
  created_at?: Date | string;
  updated_at?: Date | string;
}

export interface CartRecoveryLinkActor {
  sessionId?: string | null;
  customer?: { customer_id?: number | null } | null;
}

export interface RevokeCartRecoveryLinkInput {
  /** The raw signed token from the email/session. */
  token?: string;
  /** Revoke every active link for this cart. */
  cartId?: number;
  /** The numeric primary key or UUID of one link row. */
  linkId?: number | string;
  reason?: string;
  revokedBy?: string;
}

export type ConfirmCartRecoveryLinkResult =
  | { claimed: true; legacy: true; link: null }
  | { claimed: true; legacy: false; link: CartRecoveryLinkRow }
  | { claimed: false; legacy: false; link: CartRecoveryLinkRow | null };

export function hashCartRecoveryToken(token: string): string {
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('A cart recovery token is required');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export async function findCartRecoveryLinkByToken(
  token: string
): Promise<CartRecoveryLinkRow | null> {
  const tokenHash = hashCartRecoveryToken(token);
  const row = (await select()
    .from('cart_recovery_link')
    .where('token_hash', '=', tokenHash)
    .load(pool)) as CartRecoveryLinkRow | null;
  return row ?? null;
}

async function findCartRecoveryLinkById(
  linkId: number
): Promise<CartRecoveryLinkRow | null> {
  const row = (await select()
    .from('cart_recovery_link')
    .where('cart_recovery_link_id', '=', linkId)
    .load(pool)) as CartRecoveryLinkRow | null;
  return row ?? null;
}

/**
 * Create the processing row the first time a valid link is opened. The GET
 * route calls this only after `decideCartRecovery` says the cart is ready;
 * opening still does not restore anything (email scanners may open links).
 */
export async function recordCartRecoveryOpen(
  token: string
): Promise<CartRecoveryLinkRow | null> {
  const verified = verifyCartRecoveryToken(token);
  if (!verified.ok) {
    return null;
  }
  const tokenHash = hashCartRecoveryToken(token);
  const existing = await findCartRecoveryLinkByToken(token).catch((e) => {
    debug(`Cart recovery link read failed: ${(e as Error).message}`);
    return null;
  });
  if (existing) {
    if (existing.status !== 'active') {
      return existing;
    }
    const openedCount = Number(existing.opened_count ?? 0) + 1;
    await update('cart_recovery_link')
      .given({
        opened_count: openedCount,
        first_opened_at: existing.first_opened_at ?? new Date()
      })
      .where('cart_recovery_link_id', '=', existing.cart_recovery_link_id)
      .and('status', '=', 'active')
      .execute(pool);
    return (
      (await findCartRecoveryLinkById(existing.cart_recovery_link_id).catch(
        () => null
      )) ?? existing
    );
  }

  const now = new Date();
  try {
    await insert('cart_recovery_link')
      .given({
        cart_id: verified.cartId,
        token_hash: tokenHash,
        status: 'active',
        expires_at: new Date(verified.expiresAt * 1000),
        first_opened_at: now,
        opened_count: 1
      })
      .execute(pool);
  } catch (e) {
    // Two first opens (a mail scanner and the shopper) can race on the unique
    // token hash. The winner owns the row; read it instead of failing the page.
    if ((e as { code?: string }).code !== '23505') {
      throw e;
    }
  }
  return findCartRecoveryLinkByToken(token).catch(() => null);
}

/**
 * Atomically bind the link to its first successful confirmation. The
 * conditional UPDATE is the database-level one-time gate for the link row;
 * `restoreCart` additionally claims the source cart row, so the two layers
 * cannot both hand the same saved cart to two visitors.
 */
export async function markCartRecoveryLinkConfirmed(
  token: string | undefined,
  actor: CartRecoveryLinkActor
): Promise<ConfirmCartRecoveryLinkResult> {
  if (!token) {
    return { claimed: true, legacy: true, link: null };
  }
  const link = await findCartRecoveryLinkByToken(token).catch((e) => {
    debug(`Cart recovery confirmation read failed: ${(e as Error).message}`);
    return null;
  });
  if (!link) {
    // A link issued before the registry shipped still has the cart-status
    // one-time guard in restoreCart.
    return { claimed: true, legacy: true, link: null };
  }
  if (link.status === 'confirmed') {
    return { claimed: false, legacy: false, link };
  }
  if (link.status === 'revoked') {
    return { claimed: false, legacy: false, link };
  }

  const updated = (await update('cart_recovery_link')
    .given({
      status: 'confirmed',
      confirmed_at: new Date(),
      confirmed_session_id: actor.sessionId ?? null,
      confirmed_customer_id: actor.customer?.customer_id ?? null
    })
    .where('cart_recovery_link_id', '=', link.cart_recovery_link_id)
    .and('status', '=', 'active')
    .execute(pool)) as CartRecoveryLinkRow | undefined;

  if (!updated) {
    return {
      claimed: false,
      legacy: false,
      link: await findCartRecoveryLinkById(link.cart_recovery_link_id).catch(
        () => link
      )
    };
  }
  return {
    claimed: true,
    legacy: false,
    link:
      (await findCartRecoveryLinkById(link.cart_recovery_link_id).catch(
        () => null
      )) ?? updated
  };
}

/**
 * Revoke active recovery links by raw token, cart id, or link id/UUID.
 * Confirmed links are terminal history and are not changed. Returns the rows
 * matching the selector so callers and verification scripts can read the
 * processing record.
 */
export async function revokeCartRecoveryLink(
  input: RevokeCartRecoveryLinkInput
): Promise<{ links: CartRecoveryLinkRow[] }> {
  const reason = input.reason?.trim() || null;
  const revokedBy = input.revokedBy?.trim() || null;
  const data = {
    status: 'revoked' as CartRecoveryLinkStatus,
    revoked_at: new Date(),
    revoked_reason: reason,
    revoked_by: revokedBy
  };

  let updateQuery = update('cart_recovery_link').given(data);
  let selectQuery = select().from('cart_recovery_link');

  if (input.token) {
    const tokenHash = hashCartRecoveryToken(input.token);
    updateQuery = updateQuery.where('token_hash', '=', tokenHash);
    selectQuery = selectQuery.where('token_hash', '=', tokenHash);
  } else if (input.cartId !== undefined) {
    if (!Number.isInteger(input.cartId) || input.cartId <= 0) {
      throw new TypeError('cartId must be a positive integer');
    }
    updateQuery = updateQuery.where('cart_id', '=', input.cartId);
    selectQuery = selectQuery.where('cart_id', '=', input.cartId);
  } else if (input.linkId !== undefined) {
    const linkId = input.linkId;
    if (typeof linkId === 'number' || /^\d+$/.test(String(linkId))) {
      const id = Number(linkId);
      updateQuery = updateQuery.where('cart_recovery_link_id', '=', id);
      selectQuery = selectQuery.where('cart_recovery_link_id', '=', id);
    } else {
      updateQuery = updateQuery.where('uuid', '=', String(linkId));
      selectQuery = selectQuery.where('uuid', '=', String(linkId));
    }
  } else {
    throw new TypeError('One of token, cartId or linkId is required');
  }

  await updateQuery.and('status', '=', 'active').execute(pool);
  const links = (await selectQuery.execute(pool)) as CartRecoveryLinkRow[];
  return { links };
}

export async function revokeCartRecoveryLinksForCart(
  cartId: number,
  reason = 'cart_checkout_completed',
  revokedBy = 'system'
): Promise<{ links: CartRecoveryLinkRow[] }> {
  try {
    return await revokeCartRecoveryLink({ cartId, reason, revokedBy });
  } catch (e) {
    // Subscribers must not break the order-placed event pipeline.
    error(
      `Cart recovery links for cart ${cartId} were not revoked: ${
        (e as Error).message
      }`
    );
    return { links: [] };
  }
}
