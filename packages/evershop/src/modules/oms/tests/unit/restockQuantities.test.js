import {
  computeRestockQuantities,
  sumRestockByProduct
} from '../../services/shipment/restock.js';

/**
 * The restock half of the partial-fulfillment cancel regression. The old
 * cancelOrder restocked every order_item's full qty, so canceling a
 * partially-shipped order minted stock for goods already in transit. These
 * are pure-function cases over the same GROUP BY rows the service reads.
 */
describe('computeRestockQuantities', () => {
  const committed = ['shipped', 'delivered'];

  it('no shipments at all → every ordered unit goes back', () => {
    const lines = computeRestockQuantities(
      [
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: null,
          qty: null
        }
      ],
      committed
    );
    expect(lines).toEqual([{ product_id: 10, unshipped: 4 }]);
  });

  it('one of four units shipped → only the three unshipped units return', () => {
    const lines = computeRestockQuantities(
      [
        // fetchRollupRows emits one row per (item, status); the no-shipment
        // remainder shows up as the status=null row.
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: 'shipped',
          qty: 1
        },
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: null,
          qty: null
        }
      ],
      committed
    );
    expect(lines).toEqual([{ product_id: 10, unshipped: 3 }]);
  });

  it('fully shipped across two shipments → nothing comes back', () => {
    const lines = computeRestockQuantities(
      [
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: 'delivered',
          qty: 1
        },
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: 'shipped',
          qty: 3
        }
      ],
      committed
    );
    expect(lines).toEqual([]);
  });

  it('a canceled shipment does not count as committed — its qty returns', () => {
    const lines = computeRestockQuantities(
      [
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: 'shipped',
          qty: 1
        },
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 4,
          status: 'canceled',
          qty: 2
        }
      ],
      committed
    );
    // Only 1 of 4 ever left the warehouse; the 2 canceled units were
    // released already and one unit never shipped at all → 3 back.
    expect(lines).toEqual([{ product_id: 10, unshipped: 3 }]);
  });

  it('never returns a negative quantity for over-committed fixtures', () => {
    const lines = computeRestockQuantities(
      [
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 2,
          status: 'delivered',
          qty: 5
        }
      ],
      committed
    );
    expect(lines).toEqual([]);
  });

  it('merges several order items of the same product per product', () => {
    const perItem = computeRestockQuantities(
      [
        {
          order_item_id: 1,
          product_id: 10,
          qty_ordered: 2,
          status: null,
          qty: null
        },
        {
          order_item_id: 2,
          product_id: 10,
          qty_ordered: 3,
          status: 'shipped',
          qty: 1
        },
        {
          order_item_id: 2,
          product_id: 10,
          qty_ordered: 3,
          status: null,
          qty: null
        }
      ],
      committed
    );
    expect(sumRestockByProduct(perItem)).toEqual([
      { product_id: 10, unshipped: 4 }
    ]);
  });
});
