/**
 * What an account can buy, and for how much. UntungLab only now: one-time, with an early-bird price for the first
 * buyers. JualanLab is a subscription paid by bank transfer and granted by hand (api.ts claim/admin, pages.ts
 * account page) — no combo, no early bird and no second-app price for it any more.
 */
import type { HubConfig, Item, PriceKind, Product } from './ports';

export interface Offer {
  item: Item;
  products: Product[];
  amountSen: number;
  kind: PriceKind;
  /** Price without any reduction, to show what was saved. */
  fullSen: number;
}

export type OfferRefusal = 'owned' | 'not_on_sale';

/** Bought through checkout (ToyyibPay). */
export const ITEMS: readonly Item[] = ['untunglab'];

/** Products behind an item, including historical orders ('jualanlab' alone or as part of the old 'combo'). */
export function productsOf(item: Item): Product[] {
  return item === 'combo' ? ['untunglab', 'jualanlab'] : [item];
}

export function offerFor(item: Item, owned: ReadonlySet<Product>, earlyUsed: number, cfg: Pick<HubConfig, 'prices' | 'onSale'>): Offer | OfferRefusal {
  if (item !== 'untunglab' || !cfg.onSale.untunglab) return 'not_on_sale';
  if (owned.has('untunglab')) return 'owned';
  const price = cfg.prices.untunglab;
  const kind: PriceKind = earlyUsed < price.earlySlots ? 'early' : 'normal';
  return { item, products: ['untunglab'], amountSen: kind === 'early' ? price.earlySen : price.normalSen, kind, fullSen: price.normalSen };
}
