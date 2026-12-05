import { select, sql } from '@evershop/postgres-query-builder';
import { isUuid } from 'uuid';
import { pool } from '../../../lib/postgres/connection.js';
import type { OrderRow } from '../../../types/db/index.js';
import {
  completeZeroCheckoutOrder
} from './zeroCheckout.js';
import { ZERO_CHECKOUT_CODE } from './getAvailablePaymentMethods.js';

/**
 * The order already created from a cart, if any.
 *
 * `createOrderFunc` disables the cart in the same transaction that inserts
 * the order, so a cart whose `status` is false has exactly the order row
 * carrying its `cart_id` (one order per cart — every placement endpoint
 * funnels through `createOrder`, which is the only writer of `order.cart_id`
 * from a checkout). Latest wins in the ORDER BY: defensive only, no current
 * code path can produce two rows.
 */
export async function findOrderByCartUuid(
  cartUuid: string
): Promise<OrderRow | null> {
  if (typeof cartUuid !== 'string' || !isUuid(cartUuid)) {
    return null;
  }
  const order = await select(sql('"o".*'))
    .from('order', 'o')
    .innerJoin('cart', 'c')
    .on('c.cart_id', '=', 'o.cart_id')
    .where('c.uuid', '=', cartUuid)
    .orderBy('o.order_id', 'desc')
    .load(pool);
  return (order as OrderRow | null) ?? null;
}

/**
 * Resume a checkout whose order already exists.
 *
 * Why this exists: order creation and the post-creation payment step are two
 * transactions. A free (zero-checkout) order is committed first, then
 * `completeZeroCheckoutOrder` flips it to `paid`. If that second step fails
 * (lost connection, restart, deadlock), the order exists but stays
 * `payment_status = pending`, and the client's retry of the same
 * `POST /orders` used to hit a now-disabled cart and fail — or, on a client
 * that rebuilt the cart, create a second order. The retry instead reuses the
 * existing order identity and finishes whatever the first attempt did not.
 *
 * Only the built-in zero-checkout method is resumable here: it has no
 * external payment intent, so "retry the payment" is always a safe local
 * no-op-or-complete. Gateway methods keep their own return/webhook flows.
 *
 * @returns true when an existing order was found (and recovered when needed);
 *          false when no order exists for this cart, so the caller proceeds
 *          with the normal create-order path.
 */
export async function resumeOrderFromCart(
  cartUuid: string
): Promise<{ resumed: true; order: OrderRow } | { resumed: false }> {
  const order = await findOrderByCartUuid(cartUuid);
  if (!order) {
    return { resumed: false };
  }
  const needsCompletion =
    order.payment_method === ZERO_CHECKOUT_CODE &&
    // The normal stuck state: the order committed but the flip to paid
    // failed. The placed_at clause is defensive — completion runs the two in
    // one transaction, so an unplaced paid order should not occur, but
    // re-running completion is an idempotent no-op in that case anyway.
    (order.payment_status !== 'paid' || order.placed_at === null);
  if (needsCompletion) {
    // Idempotent: a completion that already went through on a racing retry is
    // a no-op inside. A failure still throws, and the next retry tries again
    // against the same order — never a new one.
    await completeZeroCheckoutOrder(order.order_id);
    // The row was read before the completion; reload so the caller returns
    // the post-payment state (paid / placed), not the stale pending snapshot.
    const completed = await select()
      .from('order')
      .where('order_id', '=', order.order_id)
      .load(pool);
    if (completed) {
      return { resumed: true, order: completed as OrderRow };
    }
  }
  return { resumed: true, order };
}
