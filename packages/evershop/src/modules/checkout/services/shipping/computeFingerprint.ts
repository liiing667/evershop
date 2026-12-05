import crypto from 'crypto';
import type {
  ShippingContext,
  ShippingItem
} from '../../../../types/shippingProvider.js';
import { getOriginAddress } from './getOriginAddress.js';

interface CartItemLike {
  getData(key: string): unknown;
}
interface CartLike {
  getData(key: string): unknown;
  getItems(): CartItemLike[];
}

interface AddressLike {
  country?: string | null;
  administrative_area?: string | null;
  locality?: string | null;
  dependent_locality?: string | null;
  postal_code?: string | null;
}

/**
 * Subset of an address that affects provider quotes: the country, every
 * geographic level and the postal code (spec § 3.10). Different copies of an
 * address with the same destination-relevant fields produce the same hash.
 * `recipient`, `telephone`, the street lines and `extra` are excluded.
 */
function pickAddressFields(addr: AddressLike | null | undefined): AddressLike {
  return {
    country: addr?.country ?? null,
    administrative_area: addr?.administrative_area ?? null,
    locality: addr?.locality ?? null,
    dependent_locality: addr?.dependent_locality ?? null,
    postal_code: addr?.postal_code ?? null
  };
}

function sha1Hex(payload: unknown): string {
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex');
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function itemsSignature(
  items: Array<[productId: number, qty: number]>
): Array<[number, number]> {
  const copy = items.slice();
  copy.sort(([aP, aQ], [bP, bQ]) => aP - bP || aQ - bQ);
  return copy;
}

/**
 * Compute a fingerprint for the cart's shipping-relevant state, directly from
 * the live cart DataObject. Used inside the `shipping_method_data` resolver.
 *
 * The shop origin IS part of the fingerprint: carriers price (and estimate
 * delivery) from the warehouse the parcel ships FROM, so moving the store to
 * another region invalidates every cached quote even when the customer's cart
 * is untouched. The origin is read from the same store settings that
 * `buildShippingContext` hands to providers via `getOriginAddress()`, so the
 * hash moves exactly when the provider's input moves. `recipient`,
 * `telephone`, street lines and `extra` stay excluded on both ends — editing
 * only the recipient's phone must not invalidate a quote.
 */
export async function computeFingerprintFromCart(
  cart: CartLike
): Promise<string> {
  const rawItems = cart.getItems().map((i) => {
    const productId = Math.trunc(toNumber(i.getData('product_id')));
    const qty = Math.trunc(toNumber(i.getData('qty')));
    return [productId, qty] as [number, number];
  });
  const origin = await getOriginAddress();
  const payload = {
    origin: pickAddressFields(origin),
    destination: pickAddressFields(
      cart.getData('shipping_address') as AddressLike | null | undefined
    ),
    totalWeight: toNumber(cart.getData('total_weight')),
    totalValue: toNumber(cart.getData('sub_total')),
    items: itemsSignature(rawItems)
  };
  return sha1Hex(payload);
}

/**
 * Compute a fingerprint from a `ShippingContext`. Used by the per-request
 * memoization layer for `provider.getMethods`.
 *
 * Produces the same hash as `computeFingerprintFromCart` for the same logical
 * cart state — the two helpers MUST stay in sync if the algorithm changes.
 * The origin is read from `ctx.origin`, which `buildShippingContext` composes
 * via the same `getOriginAddress()` the cart helper calls.
 */
export function computeFingerprintFromCtx(ctx: ShippingContext): string {
  const rawItems = ctx.items.map(
    (i: ShippingItem) => [i.productId, i.qty] as [number, number]
  );
  const payload = {
    origin: pickAddressFields(ctx.origin as AddressLike),
    destination: pickAddressFields(ctx.destination as AddressLike),
    totalWeight: ctx.totalWeight,
    totalValue: ctx.totalValue,
    items: itemsSignature(rawItems)
  };
  return sha1Hex(payload);
}
