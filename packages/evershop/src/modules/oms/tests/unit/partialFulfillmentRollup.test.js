process.env.ALLOW_CONFIG_MUTATIONS = 'true';
import config from 'config';
import {
  aggregateRollupStats,
  applyRollupRules
} from '../../services/shipment/resolveShipmentRollup.js';

/**
 * End-to-end rollup math for the two-shipment + whole-order-cancel sequence
 * the admin regression report describes. applyRollupRules itself isn't
 * exported, so these drive the exported aggregateRollupStats with the exact
 * GROUP BY rows fetchRollupRows produces and assert the predicates the rule
 * resolver (same file) consumes; the rule ordering is fixed in code.
 */
beforeAll(() => {
  config.util.setModuleDefaults('oms', {
    order: {
      shipmentStatus: {
        shipped: { name: 'Shipped', badge: 'warning', phase: 'shipped' },
        delivered: { name: 'Delivered', badge: 'success', phase: 'delivered' },
        canceled: { name: 'Canceled', badge: 'destructive', phase: 'canceled' }
      },
      shipmentRollup: {
        'all:delivered': 'delivered',
        'any:delivered': 'partially_delivered',
        'all:shipped': 'shipped',
        'any:shipped': 'partially_shipped',
        'all:canceled': 'canceled',
        'any:canceled': 'partially_canceled',
        'all:pending': 'pending'
      }
    }
  });
});

describe('partial fulfillment rollup — two shipments then cancel', () => {
  // One order line, qty 4. Shipment 1 takes 1 unit, shipment 2 takes the
  // remaining 3. The GROUP BY query returns one row per (item, status);
  // an item with no shipment row appears once with status=null.

  it('first shipment of 1/4 → partially shipped, remainder still pending', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'shipped', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(stats.anyShipped).toBe(true);
    expect(stats.allShipped).toBe(false);
    expect(stats.anyDelivered).toBe(false);
    // any:shipped fires → partially_shipped (never delivered).
  });

  it('first shipment delivered, 3 units unshipped → partially delivered', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'delivered', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(stats.anyDelivered).toBe(true);
    expect(stats.allDelivered).toBe(false);
    // any:delivered fires → partially_delivered. The order must never read
    // fully delivered while unshipped qty remains.
  });

  it('second shipment covers the remainder (in transit) → fully shipped', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'delivered', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: 'shipped', qty: 3 }
    ]);
    expect(stats.allShipped).toBe(true);
    expect(stats.allDelivered).toBe(false);
    // Rule priority puts any:delivered before all:shipped: one unit was
    // actually delivered, so the order reads partially_delivered even though
    // every unit is now committed (delivered + shipped sum to ordered).
    expect(
      applyRollupRules({ order_id: 1, order_status: 'processing' }, stats)
    ).toBe('partially_delivered');
  });

  it('whole-order cancel keeps the shipped/delivered quantities visible', () => {
    // After cancelOrder the shipment rows are NOT rewritten for shipped or
    // delivered phases, so the rollup inputs are unchanged from the previous
    // step. The order-status short-circuit only collapses to `canceled` when
    // anyShipped is false; here it stays out of the way and the goods-side
    // rollup keeps reporting shipping progress beside the canceled payment.
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'delivered', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: 'shipped', qty: 3 }
    ]);
    expect(stats.anyShipped).toBe(true);
    expect(stats.allShipped).toBe(true);
    expect(stats.anyCanceled).toBe(false);
  });

  it('cancel with no shipments at all → fully pending, short-circuit canceled', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(stats.anyShipped).toBe(false);
    expect(stats.allPending).toBe(true);
    // applyRollupRules: order.status === 'canceled' && !anyShipped →
    // 'canceled' instead of the bare 'pending' the item math would give.
    expect(
      applyRollupRules({ order_id: 1, order_status: 'canceled' }, stats)
    ).toBe('canceled');
  });

  it('partial shipment (1 of 4) then cancel → shipped progress survives, unshipped qty is still visible', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'shipped', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(stats.anyShipped).toBe(true);
    // The three unshipped units keep the item below allShipped; the
    // restock SQL returns exactly that remainder (ordered - committed).
    expect(stats.allShipped).toBe(false);
    // The canceled order's goods-side rollup must NOT collapse to
    // `canceled` while a parcel is in transit: shipping progress wins.
    expect(
      applyRollupRules({ order_id: 1, order_status: 'canceled' }, stats)
    ).toBe('partially_shipped');
  });

  it('canceled order with one delivered + one in-transit shipment → partially delivered survives', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'delivered', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: 'shipped', qty: 3 }
    ]);
    expect(
      applyRollupRules({ order_id: 1, order_status: 'canceled' }, stats)
    ).toBe('partially_delivered');
  });

  it('a live (non-canceled) unshipped order still rolls up to pending', () => {
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(
      applyRollupRules({ order_id: 1, order_status: 'processing' }, stats)
    ).toBe('pending');
  });

  it('a per-shipment cancel then whole-order cancel collapses to canceled (no shipped progress)', () => {
    // Shipment #1 was canceled through the per-shipment API, the other three
    // units never shipped. anyShipped stays false, so the whole-order cancel
    // short-circuit applies even though a canceled shipment row exists.
    const stats = aggregateRollupStats([
      { order_item_id: 1, qty_ordered: 4, status: 'canceled', qty: 1 },
      { order_item_id: 1, qty_ordered: 4, status: null, qty: null }
    ]);
    expect(stats.anyShipped).toBe(false);
    expect(stats.anyCanceled).toBe(true);
    expect(
      applyRollupRules({ order_id: 1, order_status: 'canceled' }, stats)
    ).toBe('canceled');
  });
});
