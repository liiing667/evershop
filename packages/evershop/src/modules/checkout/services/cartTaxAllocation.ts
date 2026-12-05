import {
  allocateTaxRounding,
  countActiveTaxRates,
  type TaxAllocationResult,
  type TaxAllocationLineInput
} from '../../tax/services/taxAllocation.js';
import {
  getPriceIncludingTax,
  getTaxPrecision,
  getTaxRounding,
  getTaxRoundLevel
} from '../../tax/services/taxSettings.js';

interface CartItemLike {
  getData(key: string): unknown;
}

interface CartLike {
  getItems(): CartItemLike[];
}

export type CartTaxAllocation = TaxAllocationResult & {
  applied: boolean;
  policy: 'rate_group_allocation' | 'legacy_line_sum';
  reason: string;
  distinctRateCount: number;
  roundLevel: string;
  /**
   * The amount the cart actually uses. It equals `settlementTaxAmount` when
   * `applied` is true, and the legacy display sum otherwise. Keeping both
   * makes it explicit that a single-rate document contains a hypothetical
   * rate-group calculation but did not change the charged result.
   */
  effectiveTaxAmount: number;
};

function numberValue(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionalValue(item: CartItemLike, key: string): unknown {
  try {
    return item.getData(key);
  } catch {
    return undefined;
  }
}

/**
 * Build the audit document from a live `Cart`.
 *
 * The line's `tax_amount` field stays the display value. The settlement base
 * is the same discounted unit price the item tax resolver used, but without
 * rounding it per unit or per line. Rates are grouped by their effective
 * percentage; multiple rates with per-line rounding enable reconciliation.
 * A single active rate keeps the historical line-sum result, and zero-quantity
 * / zero-rate lines remain zero.
 */
export function buildCartTaxAllocation(
  cart: CartLike,
  options: { forceApply?: boolean } = {}
): CartTaxAllocation {
  const priceIncludingTax = getPriceIncludingTax();
  const items = cart.getItems() ?? [];
  const lines: TaxAllocationLineInput[] = items.map((item, index) => {
    const quantity = Math.max(0, Math.trunc(numberValue(item.getData('qty'))));
    const discountAmount = numberValue(item.getData('discount_amount'));
    const discountPerUnit = quantity > 0 ? discountAmount / quantity : 0;
    const unitPriceKey = priceIncludingTax
      ? 'final_price_incl_tax'
      : 'final_price';
    const unitBaseAmount =
      numberValue(item.getData(unitPriceKey)) - discountPerUnit;
    const sku = optionalValue(item, 'product_sku');
    return {
      id: String(item.getData('uuid') ?? `line-${index}`),
      sku: sku ? String(sku) : undefined,
      taxRatePercent: numberValue(item.getData('tax_percent')),
      quantity,
      unitBaseAmount,
      priceIncludingTax,
      displayTaxAmount: numberValue(item.getData('tax_amount'))
    };
  });

  const precision = getTaxPrecision();
  const rounding = getTaxRounding();
  const roundLevel = getTaxRoundLevel();
  const distinctRateCount = countActiveTaxRates(lines);
  const allocation = allocateTaxRounding(lines, { precision, rounding });
  const applied =
    options.forceApply === true ||
    (distinctRateCount >= 2 &&
      (roundLevel === 'unit' || roundLevel === 'line'));

  let reason: string;
  if (options.forceApply === true) {
    reason = 'forced by caller';
  } else if (!applied && distinctRateCount < 2) {
    reason = 'single active tax rate preserves the legacy line-result sum';
  } else if (!applied) {
    reason = `tax round level "${roundLevel}" already rounds the aggregate`;
  } else {
    reason =
      'multiple tax rates with per-line rounding require rate-group reconciliation';
  }

  return {
    ...allocation,
    applied,
    policy: applied ? 'rate_group_allocation' : 'legacy_line_sum',
    reason,
    distinctRateCount,
    roundLevel,
    effectiveTaxAmount: applied
      ? allocation.settlementTaxAmount
      : allocation.displayTaxAmount
  };
}

/**
 * Item tax used by the cart total. When allocation is active this is the
 * settlement (invoice) amount; otherwise the old display sum is untouched.
 */
export function getCartItemTaxTotal(
  cart: CartLike,
  allocation: CartTaxAllocation = buildCartTaxAllocation(cart)
): number {
  return (
    allocation.effectiveTaxAmount ??
    (allocation.applied
      ? allocation.settlementTaxAmount
      : allocation.displayTaxAmount)
  );
}

/**
 * The invoice line tax to freeze onto `order_item.tax_amount`.
 * Returns `null` when the allocation policy is inactive, so the caller keeps
 * the item's existing display value.
 */
export function getAllocatedTaxAmountForLine(
  lineId: string,
  allocation: CartTaxAllocation | null | undefined
): number | null {
  if (!allocation?.applied) {
    return null;
  }
  const line = allocation.lines.find((candidate) => candidate.id === lineId);
  return line ? line.allocatedTaxAmount : null;
}
