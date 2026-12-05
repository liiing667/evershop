process.env.ALLOW_CONFIG_MUTATIONS = 'true';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest
} from '@jest/globals';
import { Pool } from 'pg';
import { openScratchDb, type ScratchDb } from '../../../oms/tests/unit/helpers/orderScratchDb.js';

/**
 * Recoverable zero-checkout:
 *
 * The order row and its payment completion are two transactions. The first
 * `POST /orders` creates the free order and disables its cart, then the
 * automatic "flip to paid" step fails (a deadlock, a restart, a dropped
 * connection). The order exists but stays `payment_status = pending`.
 *
 * Before the fix, retrying the same request either failed on the now
 * disabled cart or created a SECOND order from a rebuilt cart. The retry now
 * reuses the existing order identity and finishes the payment once:
 *   - one order row for the cart, the same uuid on every response;
 *   - exactly one "Payment completed" activity and one `order_placed` event;
 *   - the order ends `paid`, with `placed_at` set;
 *   - a normal first-time free checkout still completes directly.
 *
 * Runs the real services on a scratch database with every core migration;
 * skips itself when no Postgres 13+ server is reachable.
 */
jest.setTimeout(60000);

const SCRATCH_DB = 'evershop_zero_checkout_recovery_scratch_test';

// Logger is a side-effect import of the services under test; silence it and
// keep the error calls observable.
const errors: unknown[] = [];
jest.unstable_mockModule('../../../../lib/log/logger.js', () => ({
  debug: () => undefined,
  info: () => undefined,
  success: () => undefined,
  warning: () => undefined,
  error: (e: unknown) => {
    errors.push(e);
  }
}));

const scratch: ScratchDb | null = await openScratchDb(SCRATCH_DB);
const describeDb = scratch ? describe : describe.skip;
if (!scratch) {
  // eslint-disable-next-line no-console
  console.warn(
    'zeroCheckoutRecovery.test: no local Postgres reachable — DB-backed suite skipped'
  );
}

describeDb('recoverable zero-checkout (scratch DB)', () => {
  const db = scratch?.db as Pool;

  let createOrder: typeof import('../../services/orderCreator.js')['createOrder'];
  let completeZeroCheckoutOrder: typeof import('../../services/zeroCheckout.js')['completeZeroCheckoutOrder'];
  let markZeroCheckoutOrderPaid: typeof import('../../services/zeroCheckout.js')['markZeroCheckoutOrderPaid'];
  let resumeOrderFromCart: typeof import('../../services/resumeCheckout.js')['resumeOrderFromCart'];
  let findOrderByCartUuid: typeof import('../../services/resumeCheckout.js')['findOrderByCartUuid'];

  /** A row of `table`, every required column filled from the real schema */
  async function insertRow(
    table: string,
    values: Record<string, unknown> = {}
  ): Promise<Record<string, any>> {
    const { rows: columns } = await db.query(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1
          AND is_nullable = 'NO' AND column_default IS NULL
          AND is_identity = 'NO'`,
      [table]
    );
    const given: Record<string, unknown> = {};
    columns.forEach(({ column_name: name, data_type: type }) => {
      given[name] = /int|numeric|double|real/.test(type)
        ? 1
        : type === 'boolean'
        ? false
        : /timestamp|date/.test(type)
        ? new Date()
        : /json/.test(type)
        ? '{}'
        : `on-${name}`;
    });
    Object.assign(given, values);
    const names = Object.keys(given);
    const { rows } = await db.query(
      `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')})
       VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      names.map((n) => given[n])
    );
    return rows[0];
  }

  // Columns saveOrder fills itself — never part of the cart snapshot.
  const SET_BY_SAVE_ORDER = [
    'uuid',
    'order_number',
    'status',
    'payment_status',
    'shipment_status',
    'shipping_address_id',
    'billing_address_id'
  ];

  /**
   * A zero-total cart as `createOrder` reads it: a real disabled/enabled
   * `cart` row (so `findOrderByCartUuid` can join it) plus the data shape
   * the order creator exports.
   */
  async function zeroTotalCart() {
    const cartRow = await insertRow('cart', {
      currency: 'USD',
      grand_total: 0,
      sub_total: 0,
      sub_total_incl_tax: 0,
      sub_total_with_discount: 0,
      sub_total_with_discount_incl_tax: 0,
      tax_amount: 0,
      tax_amount_before_discount: 0,
      shipping_tax_amount: 0,
      total_qty: 1,
      status: true
    });
    const { rows: required } = await db.query(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'order'
          AND is_nullable = 'NO' AND column_default IS NULL
          AND is_identity = 'NO'`
    );
    const data: Record<string, unknown> = {};
    required
      .filter(({ column_name: name }) => !SET_BY_SAVE_ORDER.includes(name))
      .forEach(({ column_name: name, data_type: type }) => {
        data[name] = /int|numeric|double|real/.test(type) ? 0 : `on-${name}`;
      });
    Object.assign(data, {
      cart_id: cartRow.cart_id,
      uuid: cartRow.uuid,
      currency: 'USD',
      grand_total: 0,
      payment_method: 'zero_checkout',
      payment_method_name: 'No payment required',
      shipping_address_id: null,
      billing_address_id: null,
      customer_email: `free-${cartRow.cart_id}@example.test`
    });
    return {
      cartUuid: cartRow.uuid,
      cartId: cartRow.cart_id,
      getData: (key: string) => data[key],
      exportData: () => ({ ...data, items: [], errors: [] }),
      getItems: () => []
    };
  }

  const orderForCart = async (cartUuid: string) =>
    (
      await db.query(
        `SELECT o.* FROM "order" o
           JOIN "cart" c ON c.cart_id = o.cart_id
          WHERE c.uuid = $1`,
        [cartUuid]
      )
    ).rows;

  const activityForOrder = async (orderId: number) =>
    (
      await db.query(
        `SELECT comment FROM order_activity
          WHERE order_activity_order_id = $1 ORDER BY order_activity_id`,
        [orderId]
      )
    ).rows.map((r) => r.comment);

  const placedEventsForOrder = async (orderId: number) =>
    (
      await db.query(
        `SELECT data FROM event
          WHERE name = 'order_placed' AND (data->>'order_id')::int = $1
          ORDER BY event_id`,
        [orderId]
      )
    ).rows;

  const cartIsDisabled = async (cartId: number) =>
    (
      await db.query(`SELECT status FROM "cart" WHERE cart_id = $1`, [
        cartId
      ])
    ).rows[0].status;

  beforeAll(async () => {
    // oms bootstrap registers the payment/order status config and the
    // changePaymentStatus projection hook the completion relies on.
    const { default: omsBootstrap } = await import(
      '../../../oms/bootstrap.js'
    );
    await omsBootstrap();
    ({ createOrder } = await import('../../services/orderCreator.js'));
    ({
      completeZeroCheckoutOrder,
      markZeroCheckoutOrderPaid
    } = await import('../../services/zeroCheckout.js'));
    ({
      resumeOrderFromCart,
      findOrderByCartUuid
    } = await import('../../services/resumeCheckout.js'));
  });

  afterAll(async () => {
    await scratch?.close();
  });

  beforeEach(() => {
    errors.length = 0;
  });

  it('a normal first-time free checkout still completes directly', async () => {
    const cart = await zeroTotalCart();

    // The real create-order transaction, then the real after-hook the
    // bootstrap registers on createOrderFunc.
    const created = await createOrder(cart);
    await markZeroCheckoutOrderPaid(created);

    const [order] = await orderForCart(cart.cartUuid);
    expect(order.order_id).toBe(created.order_id);
    expect(order.payment_status).toBe('paid');
    expect(order.status).toBe('processing');
    expect(order.placed_at).not.toBeNull();
    expect(await cartIsDisabled(cart.cartId)).toBe(false);

    const events = await placedEventsForOrder(order.order_id);
    expect(events).toHaveLength(1);
    expect(events[0].payment_status).toBe('paid');
    expect(
      (await activityForOrder(order.order_id)).filter((c) =>
        c.includes('Payment completed automatically')
      )
    ).toHaveLength(1);
    // Zero-total orders carry no gateway transaction: the payment record is
    // the order's payment_status plus the automatic-completion activity.
    const { rows: txRows } = await db.query(
      `SELECT count(*)::int AS n FROM payment_transaction
        WHERE payment_transaction_order_id = $1`,
      [order.order_id]
    );
    expect(txRows[0].n).toBe(0);
  });

  it('retry after a failed payment step resumes the SAME order and completes it', async () => {
    const cart = await zeroTotalCart();

    // --- First submission: the order transaction commits...
    const created = await createOrder(cart);

    // ...and the automatic payment completion fails afterwards, exactly as
    // the swallowed after-hook failure leaves it in production.
    const failure = new Error('connection reset by peer');
    await expect(
      markZeroCheckoutOrderPaid(created, async () => {
        throw failure;
      })
    ).resolves.toBeUndefined();
    expect(errors).toContain(failure);

    // The order exists, stuck at pending payment; its cart is disabled, so a
    // plain getCartByUUID would throw and the old retry could not proceed.
    const stuck = await findOrderByCartUuid(cart.cartUuid);
    expect(stuck?.order_id).toBe(created.order_id);
    expect(stuck?.payment_status).toBe('pending');
    expect(stuck?.placed_at).toBeNull();
    expect(await cartIsDisabled(cart.cartId)).toBe(false);

    // --- The client retries the SAME request. No new order is created:
    // the resume path finds the order and finishes its payment.
    const recovery = await resumeOrderFromCart(cart.cartUuid);
    expect(recovery.resumed).toBe(true);
    if (!recovery.resumed) {
      throw new Error('expected the existing order to be resumed');
    }
    expect(recovery.order.order_id).toBe(created.order_id);
    expect(recovery.order.uuid).toBe(created.uuid);

    // One order identity for the whole cart, now paid and placed.
    const orders = await orderForCart(cart.cartUuid);
    expect(orders).toHaveLength(1);
    expect(orders[0].payment_status).toBe('paid');
    expect(orders[0].placed_at).not.toBeNull();

    // Exactly one completion record of each kind, despite two attempts.
    expect(await placedEventsForOrder(created.order_id)).toHaveLength(1);
    const comments = await activityForOrder(created.order_id);
    expect(
      comments.filter((c) =>
        c.includes('Payment completed automatically')
      )
    ).toHaveLength(1);
    expect(comments).toContain('Order has been created');
  });

  it('a second recovery of an already-paid order is a no-op, not a duplicate', async () => {
    const cart = await zeroTotalCart();
    const created = await createOrder(cart);
    await completeZeroCheckoutOrder(created.order_id);

    // Simulate a duplicate/double-click retry landing after completion.
    const again = await resumeOrderFromCart(cart.cartUuid);
    expect(again.resumed).toBe(true);
    if (!again.resumed) {
      throw new Error('expected the existing order to be resumed');
    }
    expect(again.order.order_id).toBe(created.order_id);
    expect(again.order.payment_status).toBe('paid');

    expect(await orderForCart(cart.cartUuid)).toHaveLength(1);
    expect(await placedEventsForOrder(created.order_id)).toHaveLength(1);
    expect(
      (await activityForOrder(created.order_id)).filter((c) =>
        c.includes('Payment completed automatically')
      )
    ).toHaveLength(1);
    // Completing an already-complete order again must not throw either.
    await expect(
      completeZeroCheckoutOrder(created.order_id)
    ).resolves.toBeUndefined();
  });

  it('reports nothing to resume for a cart that never produced an order', async () => {
    const cart = await zeroTotalCart();
    const recovery = await resumeOrderFromCart(cart.cartUuid);
    expect(recovery).toEqual({ resumed: false });
    expect(await findOrderByCartUuid(cart.cartUuid)).toBeNull();
  });
});
