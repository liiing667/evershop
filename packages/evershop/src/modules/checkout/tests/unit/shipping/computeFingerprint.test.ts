import { describe, expect, it, jest } from '@jest/globals';

// Controllable origin: tests flip the mocked value to simulate the admin
// moving the warehouse to another region (no settings table needed).
const originState: { current: Record<string, unknown> } = { current: {} };
jest.unstable_mockModule(
  '../../../services/shipping/getOriginAddress.js',
  () => ({
    getOriginAddress: () => Promise.resolve(originState.current)
  })
);

const { computeFingerprintFromCart, computeFingerprintFromCtx } = await import(
  '../../../services/shipping/computeFingerprint.js'
);

const DEST = {
  recipient: 'Jane Smith',
  telephone: '+16502530000',
  address_line_1: '1600 Amphitheatre Pkwy',
  country: 'US',
  administrative_area: 'US-CA',
  locality: 'Mountain View',
  dependent_locality: null,
  postal_code: '94043',
  extra: { nickname: 'Home' }
};

const ORIGIN_A = {
  country: 'US',
  administrative_area: 'US-CA',
  locality: 'San Jose',
  address_line_1: '1 Warehouse Way',
  postal_code: '95110'
};

const ORIGIN_B = {
  // Same country, different region — the "warehouse moved to another
  // region" scenario from the bug report.
  country: 'US',
  administrative_area: 'US-NV',
  locality: 'Las Vegas',
  address_line_1: '9 Desert Rd',
  postal_code: '89101'
};

const cartLike = (address: Record<string, unknown>) => ({
  getData: (key: string) =>
    ({ shipping_address: address, total_weight: 2, sub_total: 100 })[key],
  getItems: () => [{ getData: (key: string) => ({ product_id: 1, qty: 2 })[key] }]
});
const ctxLike = (destination: Record<string, unknown>) =>
  ({
    origin: ORIGIN_A,
    destination,
    items: [{ productId: 1, qty: 2 }],
    totalWeight: 2,
    totalValue: 100
  }) as never;

describe('shipping quote fingerprint (spec § 3.10)', () => {
  it('FromCart and FromCtx agree for the same logical state', async () => {
    originState.current = ORIGIN_A;
    expect(await computeFingerprintFromCart(cartLike(DEST))).toBe(
      computeFingerprintFromCtx(ctxLike(DEST))
    );
  });

  it('changes when a destination geographic level changes — the dependent locality included', async () => {
    originState.current = ORIGIN_A;
    const base = await computeFingerprintFromCart(cartLike(DEST));
    expect(
      await computeFingerprintFromCart(
        cartLike({ ...DEST, dependent_locality: 'Ward 1' })
      )
    ).not.toBe(base);
    expect(
      await computeFingerprintFromCart(
        cartLike({ ...DEST, administrative_area: 'US-NV' })
      )
    ).not.toBe(base);
    expect(
      await computeFingerprintFromCart(cartLike({ ...DEST, postal_code: '94044' }))
    ).not.toBe(base);
  });

  it('ignores the recipient, telephone, street lines and extras', async () => {
    originState.current = ORIGIN_A;
    const base = await computeFingerprintFromCart(cartLike(DEST));
    expect(
      await computeFingerprintFromCart(
        cartLike({
          ...DEST,
          recipient: 'Someone Else',
          telephone: '+10000000000',
          address_line_1: 'Other street',
          extra: { nickname: 'Work' }
        })
      )
    ).toBe(base);
  });

  it('changes when the shop origin moves to another region', async () => {
    originState.current = ORIGIN_A;
    const before = await computeFingerprintFromCart(cartLike(DEST));

    originState.current = ORIGIN_B;
    const after = await computeFingerprintFromCart(cartLike(DEST));

    // Identical cart and destination — only the warehouse moved. The cached
    // quote must be invalidated so the carrier re-prices and re-estimates
    // the delivery window.
    expect(after).not.toBe(before);
  });

  it('ignores non-geographic origin fields (street line) but tracks postal code', async () => {
    originState.current = ORIGIN_A;
    const base = await computeFingerprintFromCart(cartLike(DEST));

    originState.current = {
      ...ORIGIN_A,
      address_line_1: '777 Other Street'
    };
    expect(await computeFingerprintFromCart(cartLike(DEST))).toBe(base);

    originState.current = {
      ...ORIGIN_A,
      postal_code: '95112'
    };
    expect(await computeFingerprintFromCart(cartLike(DEST))).not.toBe(base);
  });

  it('FromCtx changes when ctx.origin moves, staying in sync with FromCart', async () => {
    const base = computeFingerprintFromCtx(ctxLike(DEST));
    const moved = computeFingerprintFromCtx({
      ...(ctxLike(DEST) as object),
      origin: ORIGIN_B
    } as never);
    expect(moved).not.toBe(base);

    originState.current = ORIGIN_B;
    expect(await computeFingerprintFromCart(cartLike(DEST))).toBe(moved);
  });
});
