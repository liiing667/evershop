import { beforeEach, describe, expect, it, jest } from '@jest/globals';

/**
 * `POST /orders` retry behavior.
 *
 * A free order is committed before its automatic payment step. When that
 * step fails, the client retries the same request. The route must let
 * `resumeOrderFromCart` finish the EXISTING order and return it — never call
 * `createOrder` again (a second order) and never 400 on the disabled cart.
 * A first-time request, with nothing to resume, keeps the old direct path.
 */

const CART_UUID = '0b9c2f3e-6f4e-4a8e-9a55-1f0f8a6c2d11';
const ORDER_UUID = '7c2e5a91-3b6d-4f1c-9e87-2d4b6f8a1c03';

let resumeResult;
let resumeCalls = [];
let createOrderCalls = [];
let getCartResult;

jest.unstable_mockModule('../../services/resumeCheckout.js', () => ({
  resumeOrderFromCart: async (cartUuid) => {
    resumeCalls.push(cartUuid);
    return resumeResult;
  }
}));

jest.unstable_mockModule('../../services/orderCreator.js', () => ({
  createOrder: async (cart) => {
    createOrderCalls.push(cart);
    return { uuid: ORDER_UUID, order_id: 99 };
  }
}));

jest.unstable_mockModule('../../services/getCartByUUID.js', () => ({
  getCartByUUID: async () => getCartResult
}));

// Every query the detail loader runs resolves to a representative row.
const queryChain = {
  from: () => queryChain,
  where: () => queryChain,
  orderBy: () => queryChain,
  innerJoin: () => queryChain,
  on: () => queryChain,
  load: async () => ({
    order_id: 7,
    uuid: ORDER_UUID,
    shipping_address_id: null,
    billing_address_id: null
  }),
  execute: async () => []
};
jest.unstable_mockModule('@evershop/postgres-query-builder', () => ({
  select: () => queryChain
}));
jest.unstable_mockModule('../../../../lib/postgres/connection.js', () => ({
  pool: {}
}));
jest.unstable_mockModule('../../../../lib/router/buildUrl.js', () => ({
  buildUrl: (routeId, params) => `/admin/orders/${params.id}`
}));
jest.unstable_mockModule('../../../../lib/locale/translate/translate.js', () => ({
  translate: (text) => text
}));
jest.unstable_mockModule('../../../../lib/log/logger.js', () => ({
  error: () => undefined
}));

const { default: placeOrder } = await import(
  '../../api/createOrder/placeOrder.js'
);

function responseStub() {
  return {
    statusCode: null,
    body: null,
    $body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
    }
  };
}

describe('POST /orders recovery branch', () => {
  beforeEach(() => {
    resumeCalls = [];
    createOrderCalls = [];
    resumeResult = { resumed: false };
    getCartResult = { hasError: () => false, getErrors: () => ({}) };
  });

  it('a retried request returns the resumed order and never creates another', async () => {
    const existingOrder = {
      order_id: 7,
      uuid: ORDER_UUID,
      payment_status: 'paid',
      payment_method: 'zero_checkout'
    };
    resumeResult = { resumed: true, order: existingOrder };

    const request = { body: { cart_id: CART_UUID } };
    const response = responseStub();
    let nextCalled = false;
    await placeOrder(request, response, () => {
      nextCalled = true;
    });

    expect(resumeCalls).toEqual([CART_UUID]);
    expect(createOrderCalls).toEqual([]);
    expect(response.statusCode).toBe(200);
    expect(response.$body.data.uuid).toBe(ORDER_UUID);
    expect(response.$body.data.links[0].href).toBe(
      `/admin/orders/${ORDER_UUID}`
    );
    expect(nextCalled).toBe(true);
  });

  it('a first-time request with nothing to resume follows the normal create path', async () => {
    const request = { body: { cart_id: CART_UUID } };
    const response = responseStub();
    await placeOrder(request, response, () => {});

    expect(resumeCalls).toEqual([CART_UUID]);
    expect(createOrderCalls).toHaveLength(1);
    expect(response.statusCode).toBe(200);
    expect(response.$body.data.uuid).toBe(ORDER_UUID);
  });

  it('an invalid first-time cart is still rejected', async () => {
    getCartResult = null;
    const request = { body: { cart_id: CART_UUID } };
    const response = responseStub();
    await placeOrder(request, response, () => {});

    expect(createOrderCalls).toEqual([]);
    expect(response.statusCode).toBe(400);
    expect(response.body.error.message).toBe('Invalid cart');
  });
});
