process.env.ALLOW_CONFIG_MUTATIONS = 'true';
import config from 'config';
import '../basicSetup.js';
import { Cart } from '../../services/cart/Cart.js';
import { addProcessor } from '../../../../lib/util/registry.js';
import {
  buildCartTaxAllocation,
  getAllocatedTaxAmountForLine
} from '../../services/cartTaxAllocation.js';

config.util.setModuleDefaults('pricing', {
  rounding: 'round',
  precision: 2,
  tax: {
    rounding: 'round',
    precision: 2,
    round_level: 'unit',
    price_including_tax: true
  }
});

const customProducts = new Map([
  [
    9101,
    {
      product_id: 9101,
      name: 'Allocation Ten Small',
      sku: 'TAX-10-SMALL',
      price: 1,
      status: true,
      qty: 100,
      tax_class: 1
    }
  ],
  [
    9102,
    {
      product_id: 9102,
      name: 'Allocation Ten Qty Three',
      sku: 'TAX-10-Q3',
      price: 2,
      status: true,
      qty: 100,
      tax_class: 1
    }
  ],
  [
    9201,
    {
      product_id: 9201,
      name: 'Allocation Fifteen Small',
      sku: 'TAX-15-SMALL',
      price: 1,
      status: true,
      qty: 100,
      tax_class: 2
    }
  ],
  [
    9202,
    {
      product_id: 9202,
      name: 'Allocation Fifteen Qty Two',
      sku: 'TAX-15-Q2',
      price: 6,
      status: true,
      qty: 100,
      tax_class: 2
    }
  ],
  [
    9301,
    {
      product_id: 9301,
      name: 'Allocation 725 Single',
      sku: 'TAX-725-SINGLE',
      price: 1,
      status: true,
      qty: 100,
      tax_class: 3
    }
  ],
  [
    9302,
    {
      product_id: 9302,
      name: 'Allocation 725 Qty Three',
      sku: 'TAX-725-Q3',
      price: 3,
      status: true,
      qty: 100,
      tax_class: 3
    }
  ],
  [
    9401,
    {
      product_id: 9401,
      name: 'Allocation 537 Single',
      sku: 'TAX-537-SINGLE',
      price: 1,
      status: true,
      qty: 100,
      tax_class: 4
    }
  ],
  [
    9402,
    {
      product_id: 9402,
      name: 'Allocation 537 Qty Three',
      sku: 'TAX-537-Q3',
      price: 2,
      status: true,
      qty: 100,
      tax_class: 4
    }
  ]
]);

addProcessor('cartItemProductLoaderFunction', (previousLoader) => {
  return async (productId) =>
    customProducts.get(Number(productId)) ?? previousLoader(productId);
});

async function buildTwoRateCart() {
  const pricing = config.get('pricing');
  pricing.tax.rounding = 'round';
  pricing.tax.precision = 2;
  pricing.tax.round_level = 'unit';
  pricing.tax.price_including_tax = true;
  const cart = new Cart({ status: 1 });
  await cart.addItem(9101, 1);
  await cart.addItem(9102, 3);
  await cart.addItem(9201, 1);
  await cart.addItem(9202, 2);
  await cart.build();
  return cart;
}

describe('cart tax rounding allocation', () => {
  it('reconciles a cart with two tax rates and exposes the audit bridge', async () => {
    const cart = await buildTwoRateCart();
    const allocation = cart.getData('tax_allocation');
    expect(allocation.applied).toBe(true);
    expect(allocation.policy).toBe('rate_group_allocation');
    expect(allocation.distinctRateCount).toBe(2);
    expect(allocation.displayTaxAmount).toBeCloseTo(2.32, 10);
    expect(allocation.settlementTaxAmount).toBe(2.34);
    expect(allocation.effectiveTaxAmount).toBe(2.34);
    expect(allocation.roundingDifference).toBe(0.02);

    const items = cart.getItems();
    // Display rounding on the line is unchanged.
    expect(items[0].getData('tax_amount')).toBe(0.09);
    expect(items[1].getData('tax_amount')).toBe(0.54);
    expect(items[2].getData('tax_amount')).toBe(0.13);
    expect(items[3].getData('tax_amount')).toBe(1.56);

    const allocatedById = new Map(
      allocation.lines.map((line) => [line.id, line])
    );
    expect(
      allocatedById.get(items[0].getData('uuid'))?.allocatedTaxAmount
    ).toBe(0.09);
    expect(
      allocatedById.get(items[1].getData('uuid'))?.allocatedTaxAmount
    ).toBe(0.55);
    expect(
      allocatedById.get(items[2].getData('uuid'))?.allocatedTaxAmount
    ).toBe(0.13);
    expect(
      allocatedById.get(items[3].getData('uuid'))?.allocatedTaxAmount
    ).toBe(1.57);
    expect(
      allocatedById.get(items[1].getData('uuid'))?.roundingAdjustment
    ).toBe(0.01);
    expect(
      allocatedById.get(items[3].getData('uuid'))?.roundingAdjustment
    ).toBe(0.01);

    expect(cart.getData('tax_amount')).toBe(2.34);
    expect(cart.getData('total_tax_amount')).toBe(2.34);
    expect(cart.getData('sub_total_incl_tax')).toBe(20);
    expect(cart.getData('grand_total')).toBe(20);

    // This is the same mapping orderCreator.saveOrderItems() freezes onto
    // order_item.tax_amount.
    const orderItemTaxes = items.map((item) =>
      getAllocatedTaxAmountForLine(
        item.getData('uuid'),
        cart.getData('tax_allocation')
      )
    );
    expect(orderItemTaxes).toEqual([0.09, 0.55, 0.13, 1.57]);
    expect(
      orderItemTaxes.reduce((sum, value) => sum + value, 0)
    ).toBeCloseTo(2.34, 10);
  });

  it('reconciles the 7.25% and 5.37% order to the same invoice total', async () => {
    const pricing = config.get('pricing');
    pricing.tax.round_level = 'unit';
    pricing.tax.price_including_tax = true;
    const cart = new Cart({ status: 1 });
    await cart.addItem(9301, 1);
    await cart.addItem(9302, 3);
    await cart.addItem(9401, 1);
    await cart.addItem(9402, 3);
    await cart.build();

    const allocation = cart.getData('tax_allocation');
    expect(allocation.applied).toBe(true);
    expect(allocation.distinctRateCount).toBe(2);
    expect(allocation.displayTaxAmount).toBeCloseTo(1.02, 10);
    expect(allocation.settlementTaxAmount).toBe(1.04);
    expect(allocation.effectiveTaxAmount).toBe(1.04);
    expect(cart.getData('tax_amount')).toBe(1.04);
    expect(cart.getData('total_tax_amount')).toBe(1.04);
    expect(cart.getData('grand_total')).toBe(17);

    const items = cart.getItems();
    expect(
      items.map((item) =>
        getAllocatedTaxAmountForLine(
          item.getData('uuid'),
          cart.getData('tax_allocation')
        )
      )
    ).toEqual([0.07, 0.61, 0.05, 0.31]);
  });

  it('keeps the legacy line-sum result for a single tax rate', async () => {
    const pricing = config.get('pricing');
    pricing.tax.round_level = 'unit';
    pricing.tax.price_including_tax = true;
    const cart = new Cart({ status: 1 });
    await cart.addItem(9101, 1);
    await cart.addItem(9102, 3);
    await cart.build();

    const allocation = cart.getData('tax_allocation');
    expect(allocation.applied).toBe(false);
    expect(allocation.policy).toBe('legacy_line_sum');
    expect(allocation.distinctRateCount).toBe(1);
    expect(allocation.reason).toContain('single active tax rate');
    expect(allocation.effectiveTaxAmount).toBe(0.63);
    expect(cart.getData('tax_amount')).toBe(0.63);
    expect(cart.getItems()[0].getData('tax_amount')).toBe(0.09);
    expect(cart.getItems()[1].getData('tax_amount')).toBe(0.54);
    // No order line override for a single-rate cart.
    expect(
      getAllocatedTaxAmountForLine(
        cart.getItems()[0].getData('uuid'),
        allocation
      )
    ).toBe(null);
  });

  it('does not allocate a zero-quantity line', () => {
    const fakeCart = {
      getItems: () => [
        {
          getData: (key) => {
            const values = {
              uuid: 'zero-line',
              qty: 0,
              tax_percent: 10,
              discount_amount: 0,
              final_price_incl_tax: 100,
              tax_amount: 0
            };
            return values[key];
          }
        }
      ]
    };
    const allocation = buildCartTaxAllocation(fakeCart);
    expect(allocation.applied).toBe(false);
    expect(allocation.lines[0].quantity).toBe(0);
    expect(allocation.lines[0].rawTaxAmount).toBe(0);
    expect(allocation.lines[0].allocatedTaxAmount).toBe(0);
    expect(allocation.lines[0].roundingAdjustment).toBe(0);
    expect(allocation.effectiveTaxAmount).toBe(0);
  });
});
