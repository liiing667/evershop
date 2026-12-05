import { execute, type PoolClient } from '@evershop/postgres-query-builder';

/**
 * Persist the whole-order cancellation reason on the order itself.
 *
 * Before this column the reason only survived inside the free-text
 * `order_activity` row ("Order canceled (<reason>)") and the in-memory
 * `order_canceled` event. A partially-fulfilled order that is then canceled
 * needs the reason kept alongside the payment/shipment terminal states so the
 * admin order page and any API consumer can show why the unshipped remainder
 * was canceled without parsing activity prose. NULL for orders that have
 * never been canceled.
 *
 * Backfill: existing canceled orders get their reason lifted from the
 * activity comment when it carries the "Order canceled (<reason>)" shape.
 * Rows without a parseable reason stay NULL.
 */
export default async (connection: PoolClient) => {
  await execute(
    connection,
    `ALTER TABLE "order"
       ADD COLUMN IF NOT EXISTS "cancellation_reason" text DEFAULT NULL`
  );

  await execute(
    connection,
    `UPDATE "order" o
        SET "cancellation_reason" = sub.reason
       FROM (
         SELECT a.order_activity_order_id AS order_id,
                SUBSTRING(a.comment FROM '^Order canceled \\((.*)\\)$') AS reason
           FROM order_activity a
          WHERE a.comment LIKE 'Order canceled (%)'
       ) sub
      WHERE o.order_id = sub.order_id
        AND o.cancellation_reason IS NULL
        AND sub.reason IS NOT NULL`
  );
};
