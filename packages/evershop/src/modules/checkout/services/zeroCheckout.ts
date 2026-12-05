import {
  commit,
  getConnection,
  type PoolClient,
  rollback,
  startTransaction
} from '@evershop/postgres-query-builder';
import { error } from '../../../lib/log/logger.js';
import { pool } from '../../../lib/postgres/connection.js';
import type { OrderRow } from '../../../types/db/index.js';
import addOrderActivityLog from '../../oms/services/addOrderActivityLog.js';
import { markOrderPlaced } from '../../oms/services/markOrderPlaced.js';
import {
  changeOrderStatus,
  resolveOrderStatus
} from '../../oms/services/updateOrderStatus.js';
import { Cart } from './cart/Cart.js';
import {
  PaymentMethodValidationContext,
  registerPaymentMethod,
  ZERO_CHECKOUT_CODE
} from './getAvailablePaymentMethods.js';
import { addOrderValidationRule } from './orderValidator.js';

function isZeroTotal(total: unknown): boolean {
  return typeof total === 'number' && !Number.isNaN(total) && total <= 0;
}

/**
 * `grand_total` is registered by the promotion module; without it the cart
 * has no such field and `getData` throws. `undefined` means "total unknowable"
 * — zero-checkout is then never applicable.
 */
function readGrandTotal(cart: Cart): number | undefined {
  try {
    return cart.getData('grand_total') as number;
  } catch (e) {
    return undefined;
  }
}

/**
 * Registers the built-in zero-checkout payment method. Always enabled — no
 * setting, no config: its validator is purely "is the cart total 0".
 * Must be called from a module bootstrap (the registry locks afterwards).
 */
export function registerZeroCheckoutPaymentMethod(): void {
  registerPaymentMethod({
    init: () => ({ code: ZERO_CHECKOUT_CODE, name: 'No payment required' }),
    validator: (context?: PaymentMethodValidationContext) =>
      isZeroTotal(context?.cartTotal)
  });
}

/**
 * Placement-boundary guards. The `payment_method` cart-field resolver already
 * rejects every explicitly selected wrong method, but a cart whose
 * `payment_method` was never set carries no field error — these rules close
 * that bypass at `validateBeforeCreateOrder`, which both order-creation
 * endpoints funnel through. Scoped to zero-total carts on purpose: placing a
 * methodless order with a total above 0 is pre-existing platform behavior
 * and stays untouched.
 */
export function registerZeroCheckoutOrderValidation(): void {
  addOrderValidationRule({
    id: 'zeroTotalRequiresZeroCheckout',
    func: (cart: Cart) => {
      const total = readGrandTotal(cart);
      if (total === undefined || !isZeroTotal(total)) {
        return true;
      }
      return cart.getData('payment_method') === ZERO_CHECKOUT_CODE;
    },
    errorMessage:
      "Zero-total orders must use the 'No payment required' payment method"
  });
  addOrderValidationRule({
    id: 'zeroCheckoutRequiresZeroTotal',
    func: (cart: Cart) => {
      if (cart.getData('payment_method') !== ZERO_CHECKOUT_CODE) {
        return true;
      }
      return isZeroTotal(readGrandTotal(cart));
    },
    errorMessage:
      "The 'No payment required' payment method cannot be used when the order total is greater than zero"
  });
}

/**
 * Flips a freshly created zero-checkout order to `paid` and marks it placed,
 * in one transaction: status update, activity log, then `markOrderPlaced`,
 * so `order_placed` carries the paid order and exists only if the payment
 * status was saved. The `changePaymentStatus` after-hook recomputes
 * `order.status` from the PSO mapping on the same connection.
 *
 * Idempotent and resumable. A free order is created in its own transaction
 * first; this step runs afterwards and can fail after the order row already
 * committed (a dropped connection, a restart, a transient deadlock). The
 * client then retries the same `POST /orders` request, and the retry must
 * finish THIS order instead of creating a second one:
 *   - the `payment_status` flip is conditional
 *     (`WHERE payment_status IS DISTINCT FROM 'paid'`) and its RETURNING row
 *     decides whether the activity log and status projection run, so a retry
 *     that finds the order already paid adds no second "Payment completed"
 *     entry and writes no duplicate status-change event;
 *   - `markOrderPlaced` is one-shot by itself (it only sets `placed_at`
 *     while it is NULL and emits `order_placed` at most once);
 *   - every statement is in one transaction, so a failure rolls the whole
 *     attempt back and leaves the order in a clean retryable state.
 */
export async function completeZeroCheckoutOrder(orderId: number): Promise<void> {
  const connection = await getConnection(pool);
  try {
    await startTransaction(connection);
    const flipped = await flipPaymentStatusToPaid(orderId, connection);
    if (flipped) {
      await addOrderActivityLog(
        orderId,
        'Payment completed automatically (zero-total order)',
        false,
        connection
      );
      // Same projection the `changePaymentStatus` after-hook performs for a
      // normal `updatePaymentStatus` call: (paid, current shipment) -> order
      // status, clamped against any forward progress already made.
      const order = (await connection.query(
        `SELECT "shipment_status", "status" FROM "order"
          WHERE "order_id" = $1`,
        [orderId]
      )).rows[0] as { shipment_status: string; status: string | null };
      await changeOrderStatus(
        orderId,
        resolveOrderStatus('paid', order.shipment_status),
        connection
      );
    }
    await markOrderPlaced(orderId, connection);
    await commit(connection);
  } catch (e) {
    await rollback(connection);
    throw e;
  }
}

/**
 * Pending -> paid transition that reports whether THIS call performed it.
 * A single guarded UPDATE: the RETURNING row exists only when the order was
 * not already `paid`, so the recovery path (a retried `POST /orders` for an
 * order whose first completion attempt died halfway) cannot write a second
 * payment-status change or a second activity log.
 *
 * @returns true when this call moved the order to `paid`; false when the
 *          order was already paid (a previous attempt finished the work).
 */
async function flipPaymentStatusToPaid(
  orderId: number,
  connection: PoolClient
): Promise<boolean> {
  const { rows } = await connection.query(
    `UPDATE "order"
       SET "payment_status" = 'paid'
     WHERE "order_id" = $1 AND "payment_status" IS DISTINCT FROM 'paid'
     RETURNING "order_id"`,
    [orderId]
  );
  return rows.length > 0;
}

/**
 * `hookAfter('createOrderFunc')` handler. Runs after the order transaction
 * has committed: a failure here must NOT surface as a failed checkout for an
 * order that already exists, so it logs and swallows — the order then stays
 * `pending` for manual review, the same failure class as a lost gateway
 * webhook.
 */
export async function markZeroCheckoutOrderPaid(
  order:
    | (Partial<OrderRow> & Pick<OrderRow, 'order_id' | 'payment_method'>)
    | null
    | undefined,
  complete: (orderId: number) => Promise<void> = completeZeroCheckoutOrder
): Promise<void> {
  if (!order || order.payment_method !== ZERO_CHECKOUT_CODE) {
    return;
  }
  try {
    await complete(order.order_id);
  } catch (e) {
    error(e);
  }
}
