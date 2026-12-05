import { describe, expect, it } from '@jest/globals';
import {
  allocateTaxRounding,
  calculateRawLineTax,
  countActiveTaxRates,
  roundTaxAmount,
  type TaxAllocationResult
} from '../../services/taxAllocation.js';

const byId = (result: TaxAllocationResult) =>
  new Map(result.lines.map((line) => [line.id, line]));

describe('tax rounding allocation', () => {
  it('reconciles two tax-rate groups and preserves an auditable cent adjustment', () => {
    const result = allocateTaxRounding(
      [
        {
          id: 'a-10-small',
          taxRatePercent: 10,
          quantity: 1,
          unitBaseAmount: 1,
          priceIncludingTax: true,
          displayTaxAmount: 0.09
        },
        {
          id: 'a-10-qty3',
          taxRatePercent: 10,
          quantity: 3,
          unitBaseAmount: 2,
          priceIncludingTax: true,
          displayTaxAmount: 0.54
        },
        {
          id: 'b-15-small',
          taxRatePercent: 15,
          quantity: 1,
          unitBaseAmount: 1,
          priceIncludingTax: true,
          displayTaxAmount: 0.13
        },
        {
          id: 'b-15-qty2',
          taxRatePercent: 15,
          quantity: 2,
          unitBaseAmount: 6,
          priceIncludingTax: true,
          displayTaxAmount: 1.56
        }
      ],
      { precision: 2, rounding: 'round' }
    );

    expect(countActiveTaxRates(result.lines)).toBe(2);
    expect(result.displayTaxAmount).toBeCloseTo(2.32, 10);
    expect(result.settlementTaxAmount).toBe(2.34);
    expect(result.roundingDifference).toBe(0.02);
    expect(result.hasAdjustments).toBe(true);

    const lines = byId(result);
    expect(lines.get('a-10-small')?.allocatedTaxAmount).toBe(0.09);
    expect(lines.get('a-10-small')?.roundingAdjustment).toBe(0);
    expect(lines.get('a-10-qty3')?.allocatedTaxAmount).toBe(0.55);
    expect(lines.get('a-10-qty3')?.roundingAdjustment).toBe(0.01);
    expect(lines.get('b-15-small')?.allocatedTaxAmount).toBe(0.13);
    expect(lines.get('b-15-small')?.roundingAdjustment).toBe(0);
    expect(lines.get('b-15-qty2')?.allocatedTaxAmount).toBe(1.57);
    expect(lines.get('b-15-qty2')?.roundingAdjustment).toBe(0.01);

    for (const group of result.groups) {
      const lineSum = group.lines.reduce(
        (sum, line) => sum + line.allocatedTaxAmount,
        0
      );
      expect(lineSum).toBeCloseTo(group.settlementTaxAmount, 10);
      expect(group.targetMinor).toBe(
        Math.round(group.settlementTaxAmount * 100)
      );
    }

    const allocatedSum = result.lines.reduce(
      (sum, line) => sum + line.allocatedTaxAmount,
      0
    );
    expect(allocatedSum).toBeCloseTo(result.settlementTaxAmount, 10);
  });

  it('also reconciles the second verification order at 7.25% and 5.37%', () => {
    const result = allocateTaxRounding(
      [
        {
          id: 'c-725-single',
          taxRatePercent: 7.25,
          quantity: 1,
          unitBaseAmount: 1,
          priceIncludingTax: true,
          displayTaxAmount: 0.07
        },
        {
          id: 'c-725-qty3',
          taxRatePercent: 7.25,
          quantity: 3,
          unitBaseAmount: 3,
          priceIncludingTax: true,
          displayTaxAmount: 0.6
        },
        {
          id: 'd-537-single',
          taxRatePercent: 5.37,
          quantity: 1,
          unitBaseAmount: 1,
          priceIncludingTax: true,
          displayTaxAmount: 0.05
        },
        {
          id: 'd-537-qty3',
          taxRatePercent: 5.37,
          quantity: 3,
          unitBaseAmount: 2,
          priceIncludingTax: true,
          displayTaxAmount: 0.3
        }
      ],
      { precision: 2 }
    );

    expect(result.settlementTaxAmount).toBe(1.04);
    expect(result.displayTaxAmount).toBeCloseTo(1.02, 10);
    expect(result.roundingDifference).toBe(0.02);
    const lines = byId(result);
    expect(lines.get('c-725-single')?.allocatedTaxAmount).toBe(0.07);
    expect(lines.get('c-725-qty3')?.allocatedTaxAmount).toBe(0.61);
    expect(lines.get('d-537-single')?.allocatedTaxAmount).toBe(0.05);
    expect(lines.get('d-537-qty3')?.allocatedTaxAmount).toBe(0.31);
  });

  it('keeps zero-quantity and zero-rate lines at exactly zero', () => {
    const result = allocateTaxRounding(
      [
        {
          id: 'zero-qty',
          taxRatePercent: 10,
          quantity: 0,
          unitBaseAmount: 100,
          displayTaxAmount: 0
        },
        {
          id: 'zero-rate',
          taxRatePercent: 0,
          quantity: 2,
          unitBaseAmount: 100,
          displayTaxAmount: 0
        },
        {
          id: 'taxable',
          taxRatePercent: 10,
          quantity: 1,
          unitBaseAmount: 100,
          priceIncludingTax: false,
          displayTaxAmount: 10
        }
      ],
      { precision: 2 }
    );

    const lines = byId(result);
    expect(lines.get('zero-qty')?.rawTaxAmount).toBe(0);
    expect(lines.get('zero-qty')?.allocatedTaxAmount).toBe(0);
    expect(lines.get('zero-qty')?.roundingAdjustment).toBe(0);
    expect(lines.get('zero-rate')?.allocatedTaxAmount).toBe(0);
    expect(lines.get('taxable')?.allocatedTaxAmount).toBe(10);
    expect(countActiveTaxRates(result.lines)).toBe(1);
  });

  it('allocates a single-rate rounding bridge when called directly', () => {
    const result = allocateTaxRounding(
      [
        {
          id: 'large-residual',
          taxRatePercent: 10,
          quantity: 1,
          unitBaseAmount: 5,
          priceIncludingTax: true,
          displayTaxAmount: 0.45
        },
        {
          id: 'small-residual',
          taxRatePercent: 10,
          quantity: 1,
          unitBaseAmount: 1,
          priceIncludingTax: true,
          displayTaxAmount: 0.09
        }
      ],
      { precision: 2 }
    );

    expect(result.settlementTaxAmount).toBe(0.55);
    const lines = byId(result);
    expect(lines.get('large-residual')?.allocatedTaxAmount).toBe(0.46);
    expect(lines.get('small-residual')?.allocatedTaxAmount).toBe(0.09);
    expect(result.roundingDifference).toBe(0.01);
  });

  it('supports ceil and floor group targets without breaking the sum identity', () => {
    const lines = [
      {
        id: 'one',
        taxRatePercent: 7.25,
        quantity: 1,
        unitBaseAmount: 1,
        priceIncludingTax: true
      },
      {
        id: 'two',
        taxRatePercent: 7.25,
        quantity: 1,
        unitBaseAmount: 2,
        priceIncludingTax: true
      }
    ];
    const ceil = allocateTaxRounding(lines, {
      precision: 2,
      rounding: 'ceil'
    });
    const floor = allocateTaxRounding(lines, {
      precision: 2,
      rounding: 'floor'
    });

    expect(ceil.settlementTaxAmount).toBe(0.21);
    expect(floor.settlementTaxAmount).toBe(0.2);
    for (const result of [ceil, floor]) {
      const sum = result.lines.reduce(
        (total, line) => total + line.allocatedTaxAmount,
        0
      );
      expect(sum).toBeCloseTo(result.settlementTaxAmount, 10);
      expect(result.lines.every((line) => line.allocatedMinor >= 0)).toBe(true);
    }
  });

  it('calculates raw inclusive and exclusive tax with the same formulas as calculateTaxAmount', () => {
    expect(calculateRawLineTax(10, 100, 1, false)).toBe(10);
    expect(calculateRawLineTax(10, 100, 1, true)).toBeCloseTo(9.09090909, 6);
    expect(calculateRawLineTax(7.25, 123.45, 3, true)).toBeCloseTo(
      25.035312,
      5
    );
    expect(roundTaxAmount(8.950125, 2, 'round')).toBe(8.95);
    expect(roundTaxAmount(8.950125, 1, 'ceil')).toBe(9);
    expect(roundTaxAmount(8.950125, 1, 'floor')).toBe(8.9);
  });

  it('does not let a large amount lose a cent to binary floating-point error', () => {
    // 123456.78 * 100 is 12345678.000000002 in binary floating point.
    expect(roundTaxAmount(123456.78, 2, 'ceil')).toBe(123456.78);
    expect(roundTaxAmount(123456.78, 2, 'floor')).toBe(123456.78);
  });
});
