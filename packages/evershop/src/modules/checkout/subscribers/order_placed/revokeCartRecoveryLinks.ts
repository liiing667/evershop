import { error } from '../../../../lib/log/logger.js';
import type { EventData } from '../../../../types/event.js';
import { revokeCartRecoveryLinksForCart } from '../../services/cartRecoveryLink.js';

/**
 * A completed placement is the terminal state for the cart that became an
 * order. Revoke every still-active recovery link for that cart so a forwarded
 * old email cannot present the saved cart again. Links already `confirmed` by a
 * recovery restore stay as history; the cart/order checks in
 * `decideCartRecovery` remain the defense for links without a registry row.
 *
 * This runs from the durable `order_placed` event (COD emits it immediately
 * after order creation; online payments emit it when payment is accepted).
 * Unpaid pending orders do not emit it, so an abandoned payment whose order
 * is later canceled and whose cart is given back still recovers normally.
 */
export default async function revokeCartRecoveryLinksOnOrderPlaced(
  data: EventData<'order_placed'>
): Promise<void> {
  try {
    const cartId = data?.cart_id;
    if (!Number.isInteger(cartId) || (cartId as number) <= 0) {
      return;
    }
    await revokeCartRecoveryLinksForCart(
      cartId as number,
      'order_placed',
      'order_placed'
    );
  } catch (e) {
    error(
      `Failed to revoke cart recovery links after order_placed: ${
        (e as Error).message
      }`
    );
  }
}
