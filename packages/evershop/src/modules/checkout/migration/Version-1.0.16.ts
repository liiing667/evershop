import { execute, type PoolClient } from '@evershop/postgres-query-builder';

/**
 * Auditable multi-rate tax allocation.
 *
 * The cart's computed `tax_allocation` document keeps both the per-line
 * display rounding and the rate-group settlement amounts, plus each line's
 * rounding adjustment. It is persisted so the checkout summary and the
 * placed order can be audited against the same data. At order placement the
 * document is copied to `order.tax_allocation`, and the allocated line tax is
 * frozen into the existing `order_item.tax_amount` column.
 *
 * Null for historical carts/orders and for carts in which reconciliation was
 * not needed (single rate, or `round_level = total`).
 */
export default async (connection: PoolClient) => {
  await execute(
    connection,
    `ALTER TABLE "cart" ADD COLUMN IF NOT EXISTS "tax_allocation" jsonb`
  );
  await execute(
    connection,
    `ALTER TABLE "order" ADD COLUMN IF NOT EXISTS "tax_allocation" jsonb`
  );
};
