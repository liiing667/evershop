/**
 * Tax-inclusive, multi-rate reconciliation.
 *
 * Per-line tax is rounded for display: a tax-inclusive catalogue price at 10 %
 * gives one line $0.09 and another $0.54, and the cart summary used to add
 * those rounded values. The invoice, however, is calculated from the raw
 * (unrounded) tax base of each tax-rate group and rounded once. Depending on
 * the rate and the tax precision the two answers differ by a cent or two.
 *
 * This module keeps both answers:
 *
 * - `displayTaxAmount` is the old per-line rounded value (what the line shows);
 * - `settlementTaxAmount` is the rate-group target (what the invoice charges);
 * - every line gets an `allocatedTaxAmount` and `roundingAdjustment` so the
 *   settlement amount can be distributed back to the document with a largest
 *   remainder method and audited afterwards.
 *
 * The allocation is deliberately pure and integer-minor-unit based. The cart
 * adapter (`checkout/services/cartTaxAllocation.ts`) supplies the effective
 * rate, quantity, discounted unit base and the existing display value.
 */

export type TaxRoundingMode = 'round' | 'ceil' | 'floor' | 'up' | 'down';
export type NormalizedTaxRounding = 'round' | 'ceil' | 'floor';

export interface TaxAllocationLineInput {
  id: string;
  sku?: string;
  taxRatePercent: number | string;
  quantity: number | string;
  unitBaseAmount: number | string;
  priceIncludingTax?: boolean;
  displayTaxAmount?: number | string;
}

export interface TaxAllocationLine {
  id: string;
  sku: string | null;
  taxRatePercent: number;
  quantity: number;
  unitBaseAmount: number;
  priceIncludingTax: boolean;
  rawTaxAmount: number;
  displayTaxAmount: number;
  allocatedTaxAmount: number;
  roundingAdjustment: number;
  allocatedMinor: number;
  rawMinor: number;
  remainderMinor: number;
}

export interface TaxAllocationRateGroup {
  taxRatePercent: number;
  rateKey: string;
  rawTaxAmount: number;
  displayTaxAmount: number;
  settlementTaxAmount: number;
  roundingDifference: number;
  targetMinor: number;
  lines: TaxAllocationLine[];
}

export interface TaxAllocationResult {
  precision: number;
  rounding: NormalizedTaxRounding;
  groups: TaxAllocationRateGroup[];
  lines: TaxAllocationLine[];
  displayTaxAmount: number;
  settlementTaxAmount: number;
  roundingDifference: number;
  hasAdjustments: boolean;
}

export interface TaxAllocationOptions {
  precision?: number;
  rounding?: TaxRoundingMode | string;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeRounding(
  rounding: TaxRoundingMode | string = 'round'
): NormalizedTaxRounding {
  if (rounding === 'up') {
    return 'ceil';
  }
  if (rounding === 'down') {
    return 'floor';
  }
  if (rounding === 'ceil' || rounding === 'floor' || rounding === 'round') {
    return rounding;
  }
  return 'round';
}

/**
 * Tolerance for "this scaled value is exactly an integer" checks. A plain
 * 1e-9 fails on large amounts: 123456.78 * 100 has a float error bigger than
 * that, so `ceil` would wrongly add a minor unit. Scale the tolerance with
 * the amount.
 */
function minorTolerance(scaled: number): number {
  return Math.max(1e-9, Math.abs(scaled) * Number.EPSILON * 8);
}

/** Round a monetary amount using the tax rounding settings. */
export function roundTaxAmount(
  amount: unknown,
  precision = 2,
  rounding: TaxRoundingMode | string = 'round'
): number {
  const value = toFiniteNumber(amount);
  const digits =
    Number.isInteger(precision) && precision >= 0 ? precision : 2;
  const factor = 10 ** digits;
  const scaled = value * factor;
  const tolerance = minorTolerance(scaled);
  const mode = normalizeRounding(rounding);
  let roundedScaled: number;
  if (mode === 'ceil') {
    roundedScaled = Math.ceil(scaled - tolerance);
  } else if (mode === 'floor') {
    roundedScaled = Math.floor(scaled + tolerance);
  } else {
    roundedScaled = Math.round(scaled);
  }
  return roundedScaled / factor;
}

/**
 * Raw line tax, intentionally NOT rounded. This mirrors the formulas in
 * `calculateTaxAmount` before its rounding step.
 */
export function calculateRawLineTax(
  taxRatePercent: unknown,
  unitBaseAmount: unknown,
  quantity: unknown,
  priceIncludingTax = false
): number {
  const rate = toFiniteNumber(taxRatePercent);
  const base = toFiniteNumber(unitBaseAmount);
  const qty = Math.max(0, Math.trunc(toFiniteNumber(quantity)));
  if (qty === 0 || base === 0 || rate === 0) {
    return 0;
  }
  const unitTax = priceIncludingTax
    ? (base * rate) / (100 + rate)
    : (base * rate) / 100;
  return unitTax * qty;
}

function rateKeyOf(taxRatePercent: unknown): string {
  return toFiniteNumber(taxRatePercent).toFixed(4);
}

function floorMinor(rawMinor: number): number {
  return Math.max(0, Math.floor(rawMinor + minorTolerance(rawMinor)));
}

function allocateRateGroup(
  inputs: TaxAllocationLineInput[],
  precision: number,
  rounding: NormalizedTaxRounding,
  groupRateKey?: string
): TaxAllocationRateGroup {
  const factor = 10 ** precision;
  const rate = toFiniteNumber(inputs[0]?.taxRatePercent ?? 0);
  const rateKey = groupRateKey ?? rateKeyOf(rate);
  const workingLines = inputs.map((input, index) => {
    const rawTaxAmount = calculateRawLineTax(
      input.taxRatePercent,
      input.unitBaseAmount,
      input.quantity,
      input.priceIncludingTax ?? false
    );
    const fallbackDisplay = roundTaxAmount(
      rawTaxAmount,
      precision,
      rounding
    );
    const displayTaxAmount =
      input.displayTaxAmount === undefined
        ? fallbackDisplay
        : toFiniteNumber(input.displayTaxAmount);
    const rawMinor = rawTaxAmount * factor;
    const floor = floorMinor(rawMinor);
    return {
      input,
      index,
      rawTaxAmount,
      displayTaxAmount,
      rawMinor,
      floorMinor: floor,
      remainderMinor: rawMinor - floor,
      allocatedMinor: floor
    };
  });

  // The invoice target is one rounding of the raw rate-group tax, not the sum
  // of per-line display roundings.
  const rawGroupTax = workingLines.reduce(
    (sum, line) => sum + line.rawTaxAmount,
    0
  );
  const targetMinor = Math.max(
    0,
    Math.round(roundTaxAmount(rawGroupTax, precision, rounding) * factor)
  );
  const floorTotal = workingLines.reduce(
    (sum, line) => sum + line.floorMinor,
    0
  );

  // Largest-remainder distribution: every line starts at its floor, then the
  // remaining minor units go to the lines whose raw tax was closest to the
  // next cent. Ties keep input order, so the result is deterministic.
  let unitsToAllocate = targetMinor - floorTotal;
  if (unitsToAllocate > 0 && workingLines.length > 0) {
    const byRemainder = [...workingLines].sort((a, b) => {
      if (b.remainderMinor !== a.remainderMinor) {
        return b.remainderMinor - a.remainderMinor;
      }
      return a.index - b.index;
    });
    let cursor = 0;
    while (unitsToAllocate > 0) {
      const line = byRemainder[cursor % byRemainder.length];
      line.allocatedMinor += 1;
      unitsToAllocate -= 1;
      cursor += 1;
    }
  } else if (unitsToAllocate < 0 && workingLines.length > 0) {
    // Defensive: only reachable if callers supply inconsistent display values
    // or negative bases in a way the group target rounds below the floor sum.
    // Remove from the lines with the smallest remainder first.
    const byRemainder = [...workingLines].sort((a, b) => {
      if (a.remainderMinor !== b.remainderMinor) {
        return a.remainderMinor - b.remainderMinor;
      }
      return a.index - b.index;
    });
    let cursor = 0;
    let attempts = 0;
    const maxAttempts =
      byRemainder.length * Math.max(1, Math.abs(unitsToAllocate));
    while (unitsToAllocate < 0 && attempts < maxAttempts) {
      const line = byRemainder[cursor % byRemainder.length];
      if (line.allocatedMinor > 0) {
        line.allocatedMinor -= 1;
        unitsToAllocate += 1;
      }
      cursor += 1;
      attempts += 1;
    }
  }

  const lines: TaxAllocationLine[] = workingLines.map((line) => {
    const displayMinor = Math.round(line.displayTaxAmount * factor);
    const adjustmentMinor = line.allocatedMinor - displayMinor;
    return {
      id: line.input.id,
      sku: line.input.sku ?? null,
      taxRatePercent: toFiniteNumber(line.input.taxRatePercent),
      quantity: Math.max(0, Math.trunc(toFiniteNumber(line.input.quantity))),
      unitBaseAmount: toFiniteNumber(line.input.unitBaseAmount),
      priceIncludingTax: line.input.priceIncludingTax ?? false,
      rawTaxAmount: line.rawTaxAmount,
      displayTaxAmount: line.displayTaxAmount,
      allocatedTaxAmount: line.allocatedMinor / factor,
      roundingAdjustment: adjustmentMinor / factor,
      allocatedMinor: line.allocatedMinor,
      rawMinor: line.rawMinor,
      remainderMinor: line.remainderMinor
    };
  });

  const settlementTaxAmount = targetMinor / factor;
  const displayMinorTotal = lines.reduce(
    (sum, line) => sum + Math.round(line.displayTaxAmount * factor),
    0
  );
  const displayTaxAmount = displayMinorTotal / factor;

  return {
    taxRatePercent: rate,
    rateKey,
    rawTaxAmount: rawGroupTax,
    displayTaxAmount,
    settlementTaxAmount,
    roundingDifference: (targetMinor - displayMinorTotal) / factor,
    targetMinor,
    lines
  };
}

/**
 * Reconcile raw tax bases by effective tax rate and distribute each rate
 * group's settlement tax back to its lines.
 */
export function allocateTaxRounding(
  lines: TaxAllocationLineInput[],
  options: TaxAllocationOptions = {}
): TaxAllocationResult {
  const precision =
    typeof options.precision === 'number' &&
    Number.isInteger(options.precision) &&
    options.precision >= 0
      ? options.precision
      : 2;
  const rounding = normalizeRounding(options.rounding);
  const groupsByKey = new Map<string, TaxAllocationLineInput[]>();
  const order: string[] = [];

  lines.forEach((line, index) => {
    const qty = Math.max(0, Math.trunc(toFiniteNumber(line.quantity)));
    const rate = toFiniteNumber(line.taxRatePercent);
    // Zero-quantity and zero-rate lines are their own zero groups. They never
    // share a remainder pool with a taxable rate and stay exactly zero.
    const key =
      qty === 0 || rate === 0 ? `zero:${index}:${line.id}` : rateKeyOf(rate);
    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, []);
      order.push(key);
    }
    groupsByKey.get(key)?.push({ ...line, quantity: qty });
  });

  const groups = order.map((key) =>
    allocateRateGroup(groupsByKey.get(key) ?? [], precision, rounding, key)
  );

  // Preserve the caller's line order in `lines`; `groups` is the audit view.
  const orderedLines: TaxAllocationLine[] = [];
  groups.forEach((group) => {
    group.lines.forEach((line) => {
      orderedLines.push(line);
    });
  });
  const resultLines = lines
    .map((input) => orderedLines.find((line) => line.id === input.id))
    .filter((line): line is TaxAllocationLine => line !== undefined);

  const displayMinorTotal = groups.reduce(
    (sum, group) =>
      sum +
      group.lines.reduce(
        (lineSum, line) =>
          lineSum + Math.round(line.displayTaxAmount * 10 ** precision),
        0
      ),
    0
  );
  const settlementMinorTotal = groups.reduce(
    (sum, group) => sum + group.targetMinor,
    0
  );

  return {
    precision,
    rounding,
    groups,
    lines: resultLines,
    displayTaxAmount: displayMinorTotal / 10 ** precision,
    settlementTaxAmount: settlementMinorTotal / 10 ** precision,
    roundingDifference:
      (settlementMinorTotal - displayMinorTotal) / 10 ** precision,
    hasAdjustments: resultLines.some(
      (line) => line.roundingAdjustment !== 0
    )
  };
}

/** Number of distinct non-zero tax rates with at least one unit. */
export function countActiveTaxRates(
  lines: Array<Pick<TaxAllocationLineInput, 'quantity' | 'taxRatePercent'>>
): number {
  const keys = new Set<string>();
  lines.forEach((line) => {
    const qty = Math.max(0, Math.trunc(toFiniteNumber(line.quantity)));
    const rate = toFiniteNumber(line.taxRatePercent);
    if (qty > 0 && rate !== 0) {
      keys.add(rateKeyOf(rate));
    }
  });
  return keys.size;
}
