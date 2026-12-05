import {
  commit,
  getConnection,
  PoolClient,
  rollback,
  select,
  startTransaction,
  update
} from '@evershop/postgres-query-builder';
import { emit } from '../../../lib/event/emitter.js';
import { error } from '../../../lib/log/logger.js';
import { pool } from '../../../lib/postgres/connection.js';
import { getConfig } from '../../../lib/util/getConfig.js';
import { hookable, hookBefore, hookAfter } from '../../../lib/util/hookable.js';
import { OrderRow, PaymentTransactionRow } from '../../../types/db/index.js';
import { PaymentStatus } from '../../../types/order.js';
import { getPaymentMethodFactory } from '../../checkout/services/getAvailablePaymentMethods.js';
import addOrderActivityLog from './addOrderActivityLog.js';
import { recomputeOrderShipmentStatus } from './recomputeOrderShipmentStatus.js';
import {
  computeRestockQuantities,
  sumRestockByProduct
} from './shipment/restock.js';
import { updatePaymentStatus } from './updatePaymentStatus.js';
import { updateShipmentStatus } from './updateShipmentStatus.js';

/**
 * Order-level cancelability check. The two sides answer different questions
 * with different vocabularies:
 *
 *   - Payment side: `oms.order.paymentStatus[code].isCancelable`. Per-status
 *     boolean. Payment statuses don't have phases or rollups, so the flag
 *     stays per-status here. Defaults: pending cancelable; paid and
 *     canceled terminal (not cancelable — re-canceling a canceled order
 *     used to restock it twice, 2.4 issue #86).
 *
 *   - Shipment side: `oms.order.shipmentRollupCancelable[rollupValue]`. The
 *     map is keyed on the ORDER's rollup value (`order.shipment_status`),
 *     NOT a per-shipment status code. Reason: by the time admin clicks
 *     cancel-order, the order may be `partially_shipped` or
 *     `partially_delivered` — rollup-only values that never appear in the
 *     per-shipment status registry. Reading the per-shipment registry
 *     keyed by the rollup value blows up; the rollup-cancelable map is
 *     keyed by the right vocabulary by construction.
 *
 * Returns false if either side says no. Extensions can override via
 * `addProcessor('shipmentRollupCancelable', ...)` (rollup side) or
 * `addProcessor('paymentStatus', ...)` (payment side).
 *
 * Closes the partially-shipped/delivered crash that the per-status registry
 * deref used to throw.
 */
// Exported under a test-suffixed name so the regression test for the
// partially-shipped/delivered crash can hit `validateStatus` directly
// without spinning up a DB-touching `cancelOrder` round-trip.
export function validateStatusForTests(
  paymentStatus: string,
  shipmentStatus: string
) {
  return validateStatus(paymentStatus, shipmentStatus);
}

function validateStatus(paymentStatus: string, shipmentStatus: string) {
  const paymentStatusList = getConfig('oms.order.paymentStatus', {}) as Record<
    string,
    PaymentStatus
  >;
  const paymentStatusConfig = paymentStatusList[paymentStatus];
  if (paymentStatusConfig?.isCancelable === false) {
    return false;
  }

  // Rollup vocabulary — keyed on order.shipment_status (six possible values
  // including the rollup-only partially_shipped / partially_delivered).
  const rollupCancelable = getConfig(
    'oms.order.shipmentRollupCancelable',
    {}
  ) as Record<string, boolean>;
  if (rollupCancelable[shipmentStatus] === false) {
    return false;
  }

  return true;
}

async function updatePaymentStatusToCancel(
  orderID: number,
  connection: PoolClient
) {
  await updatePaymentStatus(orderID, 'canceled', connection);
}

/**
 * Persist the cancellation reason on the order row. The activity log keeps
 * the human-readable comment as before, but the structured column survives
 * log cleanup and gives the admin page / GraphQL API a stable field to read,
 * including on a partially-fulfilled order whose shipped remainder stays
 * visible after the whole-order cancel. An empty/whitespace reason is stored
 * as NULL so "no reason given" and "reason given" stay distinguishable.
 */
async function persistCancellationReason(
  orderID: number,
  reason: string | undefined,
  connection: PoolClient
) {
  const trimmed = reason?.trim();
  await update('order')
    .given({ cancellation_reason: trimmed ? trimmed : null })
    .where('order_id', '=', orderID)
    .execute(connection);
}

async function updateShipmentStatusToCancel(
  orderID: number,
  connection: PoolClient
) {
  // Whole-order cancel must NOT overwrite shipments that have physically left
  // the warehouse. A shipment row exists iff something was actually shipped
  // (the model has no pre-ship `pending` phase — every row starts in the
  // `shipped` phase), and both `shipped` and `delivered` represent goods the
  // customer may already hold. Canceling those rows here used to hide the
  // fulfilled part of a partially-fulfilled order: the Shipments card flipped
  // every row to "Canceled" even though a parcel was in transit.
  //
  // So whole-order cancel only touches shipments in a registered phase that
  // is neither shipped, delivered nor already canceled. With the default
  // registry (shipped/delivered/canceled only) that set is empty — the
  // unshipped REMAINDER has no shipment row by construction, and its fate is
  // represented by the order-level payment/order cancellation plus the
  // quantity-based restock below. An extension that registers a pre-shipment
  // phase in the future still gets those rows canceled here.
  const { getConfig } = await import('../../../lib/util/getConfig.js');
  const list = getConfig('oms.order.shipmentStatus', {}) as unknown as Record<
    string,
    { phase: string }
  >;
  const cancelableStatuses = Object.entries(list)
    .filter(
      ([, d]) =>
        d.phase !== 'shipped' &&
        d.phase !== 'delivered' &&
        d.phase !== 'canceled'
    )
    .map(([code]) => code);
  if (cancelableStatuses.length === 0) return;

  const shipments = await select('uuid')
    .from('shipment')
    .where('shipment_order_id', '=', orderID)
    .and('status', 'IN', cancelableStatuses)
    .execute(connection);
  for (const row of shipments as Array<{ uuid: string }>) {
    await updateShipmentStatus(row.uuid, 'canceled', connection);
  }
}

async function reStockAfterCancel(orderID: number, connection: PoolClient) {
  // Restock only the quantity that never actually shipped. A partially
  // fulfilled order keeps the fulfilled quantity out of the warehouse —
  // adding the full ordered qty back used to mint stock for goods already in
  // the customer's hands. Shipped and delivered shipments both count as
  // "committed"; canceled shipments released their items already and so do
  // not count.
  const { getConfig } = await import('../../../lib/util/getConfig.js');
  if (getConfig('oms.order.reStockAfterCancellation', true) === false) {
    return;
  }
  const list = getConfig('oms.order.shipmentStatus', {}) as unknown as Record<
    string,
    { phase: string }
  >;
  const committedStatuses = Object.entries(list)
    .filter(([, d]) => d.phase === 'shipped' || d.phase === 'delivered')
    .map(([code]) => code.replace(/'/g, "''"));
  if (committedStatuses.length === 0) {
    // No registered shipped/delivered phase: nothing can be committed, so
    // every ordered unit is unshipped and goes back. Keep the simple path
    // rather than emitting an IN (NULL) that never matches.
    await connection.query(
      `UPDATE product_inventory pi
          SET qty = pi.qty + back.unshipped
         FROM (
           SELECT product_id, SUM(qty) AS unshipped
             FROM order_item
            WHERE order_item_order_id = $1
            GROUP BY product_id
         ) back
        WHERE pi.product_inventory_product_id = back.product_id
          AND pi.manage_stock = TRUE
          AND back.unshipped > 0`,
      [orderID]
    );
    return;
  }

  // Read the same GROUP BY rows the rollup uses, run the pure quantity math
  // (unit-tested in shipment/restock), then apply the per-product totals.
  // Parameterized throughout — the old code interpolated qty/product_id into
  // the SQL string.
  const result = await connection.query(
    `SELECT oi.order_item_id,
            oi.product_id,
            oi.qty AS qty_ordered,
            s.status,
            SUM(si.qty) AS qty
       FROM order_item oi
       LEFT JOIN shipment_item si ON si.order_item_id = oi.order_item_id
       LEFT JOIN shipment s       ON s.shipment_id    = si.shipment_id
      WHERE oi.order_item_order_id = $1
      GROUP BY oi.order_item_id, oi.product_id, oi.qty, s.status`,
    [orderID]
  );
  const rows = result.rows as Array<{
    order_item_id: number;
    product_id: number;
    qty_ordered: number | string;
    status: string | null;
    qty: number | string | null;
  }>;
  const lines = sumRestockByProduct(
    // Delegate the per-item arithmetic to the shared pure helper.
    computeRestockQuantities(
      rows.map((r) => ({
        order_item_id: r.order_item_id,
        product_id: r.product_id,
        qty_ordered: Number(r.qty_ordered),
        status: r.status,
        qty: r.qty === null ? null : Number(r.qty)
      })),
      committedStatuses
    )
  );
  for (const line of lines) {
    await connection.query(
      `UPDATE product_inventory
          SET qty = qty + $1
        WHERE product_inventory_product_id = $2
          AND manage_stock = TRUE`,
      // Mirror the placement trigger: only managed stock is held/restored.
      [line.unshipped, line.product_id]
    );
  }
}

/**
 * Release an uncaptured authorization at the gateway when a voidable order is
 * canceled. Two gates, both required: the method registered a `void` handler
 * (capability) AND the current payment status is flagged `isVoidable` (state —
 * authorized, not yet captured). Runs inside the cancel transaction so a failed
 * void rolls the whole cancellation back — we never mark an order canceled while
 * its money is still held at the gateway. This is the typed replacement for the
 * per-gateway `hookAfter('changePaymentStatus')` void hooks Stripe and PayPal
 * used to register.
 */
async function maybeVoidAuthorization(order: OrderRow, connection: PoolClient) {
  if (!order.payment_method) {
    return;
  }
  const statuses = getConfig('oms.order.paymentStatus', {}) as Record<
    string,
    PaymentStatus
  >;
  if (!statuses[order.payment_status]?.isVoidable) {
    return;
  }
  const factory = await getPaymentMethodFactory(order.payment_method);
  if (!factory?.void) {
    return;
  }
  const txQuery = select()
    .from('payment_transaction')
    .orderBy('payment_transaction_id', 'DESC');
  txQuery.where('payment_transaction_order_id', '=', order.order_id);
  const txns = (await txQuery.execute(
    connection,
    false
  )) as PaymentTransactionRow[];
  const authorization = txns[0];
  if (!authorization) {
    return;
  }
  await factory.void({ order, transaction: authorization });
}

async function cancelOrder(uuid: string, reason: string | undefined) {
  const connection = await getConnection(pool);
  try {
    await startTransaction(connection);
    const order = await select()
      .from('order')
      .where('uuid', '=', uuid)
      .load(connection, false);
    if (!order) {
      throw new Error('Order not found');
    }

    const statusCheck = hookable(validateStatus, { order })(
      order.payment_status,
      order.shipment_status
    );

    if (!statusCheck) {
      throw new Error('Order is not cancelable at this status');
    }

    // Release an uncaptured authorization at the gateway before marking the
    // order canceled (voidable/authorized orders only).
    await maybeVoidAuthorization(order, connection);

    await hookable(updatePaymentStatusToCancel, { order })(
      order.order_id,
      connection
    );
    await hookable(updateShipmentStatusToCancel, { order })(
      order.order_id,
      connection
    );
    // Recompute the goods-side rollup inside the transaction. The rollup no
    // longer blanket-short-circuits to `canceled` when something shipped, so
    // the stored `order.shipment_status` has to be re-projected here: a
    // partially-fulfilled order keeps partially_shipped / partially_delivered
    // beside its canceled payment, while an unshipped order collapses to
    // `canceled`. The changeShipmentStatus hook then re-derives order.status.
    await recomputeOrderShipmentStatus(order.order_id, connection);
    await hookable(persistCancellationReason, { order })(
      order.order_id,
      reason,
      connection
    );
    await addOrderActivityLog(
      order.order_id,
      `Order canceled ${reason ? `(${reason})` : ''}`,
      false,
      connection
    );
    await hookable(reStockAfterCancel, { order })(order.order_id, connection);
    // Dedicated cancellation event (carries the reason). Emitted on this
    // connection so it commits atomically with the cancellation and reaches
    // subscribers only after commit.
    await emit(
      'order_canceled',
      { orderId: order.order_id, reason },
      connection
    );
    await commit(connection);
  } catch (err) {
    error(err);
    await rollback(connection);
    throw err;
  }
}

/**
 * Cancels an order by its UUID and adds a cancellation reason.
 * @param uuid - The UUID of the order to cancel.
 * @param reason - The reason for cancellation.
 * @returns A promise that resolves when the order is canceled.
 */
export default async (uuid: string, reason: string | undefined) => {
  await hookable(cancelOrder, { uuid })(uuid, reason);
};

export function hookBeforeValidateStatus(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    paymentStatus: string,
    shipmentStatus: string
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookBefore('validateStatus', callback, priority);
}

export function hookAfterValidateStatus(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    paymentStatus: string,
    shipmentStatus: string
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookAfter('validateStatus', callback, priority);
}

export function hookBeforeUpdatePaymentStatusToCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookBefore('updatePaymentStatusToCancel', callback, priority);
}

export function hookAfterUpdatePaymentStatusToCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookAfter('updatePaymentStatusToCancel', callback, priority);
}

export function hookBeforeUpdateShipmentStatusToCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookBefore('updateShipmentStatusToCancel', callback, priority);
}

export function hookAfterUpdateShipmentStatusToCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookAfter('updateShipmentStatusToCancel', callback, priority);
}

export function hookBeforeReStockAfterCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookBefore('reStockAfterCancel', callback, priority);
}

export function hookAfterReStockAfterCancel(
  callback: (
    this: { order: Record<string, any> },
    ...args: [
    orderID: number,
    connection: PoolClient
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookAfter('reStockAfterCancel', callback, priority);
}

export function hookBeforeCancelOrder(
  callback: (
    this: { uuid: string },
    ...args: [
    uuid: string,
    reason: string | undefined
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookBefore('cancelOrder', callback, priority);
}

export function hookAfterCancelOrder(
  callback: (
    this: { uuid: string },
    ...args: [
    uuid: string,
    reason: string | undefined
    ]
  ) => void | Promise<void>,
  priority: number = 10
): void {
  hookAfter('cancelOrder', callback, priority);
}
