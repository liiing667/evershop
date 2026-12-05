/**
 * Pure quantity math for restocking after a whole-order cancel.
 *
 * Stock was deducted when the order was placed. On cancel, only the quantity
 * that never physically shipped goes back: quantities sitting in
 * shipped/delivered-phase shipments stay deducted, and quantities in
 * canceled shipments were already released by the shipment cancel, so they
 * count as unshipped here too.
 *
 * Kept DB-free so the partial-fulfillment regression can lock the arithmetic
 * without a Postgres server; cancelOrder feeds it the GROUP BY rows.
 */
export interface RestockInputRow {
  order_item_id: number;
  product_id: number;
  qty_ordered: number;
  /** Per-shipment status code; null for an order item with no shipment row. */
  status: string | null;
  /** Quantity covered by a shipment_item at that status; null for the no-shipment row. */
  qty: number | null;
}

export interface RestockLine {
  product_id: number;
  /** Quantity to add back to product_inventory. Never negative. */
  unshipped: number;
}

/**
 * @param rows  One row per (order_item, shipment status) — the shape
 *              resolveShipmentRollup.fetchRollupRows returns.
 * @param committedStatuses  Shipment status codes whose phase is shipped or
 *              delivered (goods that physically left the warehouse).
 */
export function computeRestockQuantities(
  rows: RestockInputRow[],
  committedStatuses: readonly string[]
): RestockLine[] {
  const committed = new Set(committedStatuses);
  // Aggregate per order item first: an item can span several shipments with
  // different statuses, so committed qty is a sum, then subtract once.
  const perItem = new Map<
    number,
    { product_id: number; ordered: number; committedQty: number }
  >();
  for (const row of rows) {
    const entry = perItem.get(row.order_item_id) ?? {
      product_id: row.product_id,
      ordered: 0,
      committedQty: 0
    };
    entry.ordered = Math.max(entry.ordered, row.qty_ordered);
    if (row.status && committed.has(row.status)) {
      entry.committedQty += Number(row.qty ?? 0);
    }
    perItem.set(row.order_item_id, entry);
  }

  const lines: RestockLine[] = [];
  for (const entry of perItem.values()) {
    // Never negative: an over-committed fixture must not drain stock.
    const unshipped = Math.max(0, entry.ordered - entry.committedQty);
    if (unshipped > 0) lines.push({ product_id: entry.product_id, unshipped });
  }
  return lines;
}

/**
 * Merge per-item restock lines into per-product totals (several order items
 * can reference the same product on one order).
 */
export function sumRestockByProduct(lines: RestockLine[]): RestockLine[] {
  const byProduct = new Map<number, number>();
  for (const line of lines) {
    byProduct.set(
      line.product_id,
      (byProduct.get(line.product_id) ?? 0) + line.unshipped
    );
  }
  return [...byProduct.entries()].map(([product_id, unshipped]) => ({
    product_id,
    unshipped
  }));
}
