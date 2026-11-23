import { prisma } from "../../database/prisma.js";

/**
 * The single source of truth for sale prices.
 *
 * Every place that shows or charges a price (catalogue responses, cart, checkout quote, order placement) asks this
 * module. Prices always come from the database; nothing a browser sends is used as a price or a discount.
 *
 * Money is integer paise. A sale saving is rounded down to whole rupees, so the price a customer sees on the
 * storefront (shown in whole rupees) is exactly the price checkout charges.
 */

export type DiscountType = "PERCENTAGE" | "FIXED_AMOUNT";

export interface PromotionRule {
  campaignId: string;
  name: string;
  badgeText: string | null;
  discountType: DiscountType;
  /** PERCENTAGE: whole percent (1-90). FIXED_AMOUNT: paise off each unit. */
  discountValue: number;
  /** Optional cap on the per-unit saving of a percentage sale, in paise. */
  maxDiscountMinor: number | null;
  startsAt: Date;
  endsAt: Date;
  allowCouponStacking: boolean;
}

/** productId -> the sale rules that include it (normally one; more only if an overlap slipped past the checks). */
export type PromotionIndex = Map<string, PromotionRule[]>;

/** A sale never takes an item below ₹1. */
export const MIN_SALE_PRICE_MINOR = 100;

/** Saving per unit, in paise, for one catalogue price. */
export interface DiscountTerms {
  discountType: DiscountType | string;
  discountValue: number;
  maxDiscountMinor: number | null;
}

export function discountPerUnit(priceMinor: number, rule: DiscountTerms): number {
  if (!Number.isInteger(priceMinor) || priceMinor <= MIN_SALE_PRICE_MINOR) return 0;
  if (!Number.isInteger(rule.discountValue) || rule.discountValue <= 0) return 0;
  let saving = rule.discountType === "PERCENTAGE" ? (priceMinor * Math.min(rule.discountValue, 90)) / 100 : rule.discountValue;
  if (rule.discountType === "PERCENTAGE" && rule.maxDiscountMinor != null && rule.maxDiscountMinor > 0) {
    saving = Math.min(saving, rule.maxDiscountMinor);
  }
  saving = Math.floor(saving / 100) * 100; // whole rupees
  saving = Math.min(saving, priceMinor - MIN_SALE_PRICE_MINOR);
  return Math.max(0, saving);
}

export function salePriceMinor(priceMinor: number, rule: Parameters<typeof discountPerUnit>[1]): number {
  return priceMinor - discountPerUnit(priceMinor, rule);
}

export function isLive(rule: Pick<PromotionRule, "startsAt" | "endsAt">, now: Date): boolean {
  return rule.startsAt.getTime() <= now.getTime() && now.getTime() < rule.endsAt.getTime();
}

/**
 * The rule that applies to a product right now. Overlapping sales on one product are refused when a sale is
 * activated; if two ever overlap anyway, the customer gets the larger saving (ties: the sale ending first, then id),
 * so the result never depends on database row order.
 */
export function pickRule(rules: PromotionRule[] | undefined, basePriceMinor: number, now: Date): PromotionRule | null {
  if (!rules || rules.length === 0) return null;
  let best: PromotionRule | null = null;
  let bestSaving = 0;
  for (const rule of rules) {
    if (!isLive(rule, now)) continue;
    const saving = discountPerUnit(basePriceMinor, rule);
    if (saving <= 0) continue;
    if (
      !best ||
      saving > bestSaving ||
      (saving === bestSaving &&
        (rule.endsAt.getTime() < best.endsAt.getTime() ||
          (rule.endsAt.getTime() === best.endsAt.getTime() && rule.campaignId < best.campaignId)))
    ) {
      best = rule;
      bestSaving = saving;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Loading the live rules
// ---------------------------------------------------------------------------------------------

const CACHE_MS = 30_000;
let cache: { loadedAt: number; index: PromotionIndex } | null = null;

/** Called after any admin change so this instance shows it at once (other instances within CACHE_MS). */
export function invalidatePromotionCache() {
  cache = null;
}

function toRule(c: any): PromotionRule {
  return {
    campaignId: c.id,
    name: c.name,
    badgeText: c.badgeText ?? null,
    discountType: c.discountType === "FIXED_AMOUNT" ? "FIXED_AMOUNT" : "PERCENTAGE",
    discountValue: c.discountValue,
    maxDiscountMinor: c.maxDiscountMinor ?? null,
    startsAt: new Date(c.startsAt),
    endsAt: new Date(c.endsAt),
    allowCouponStacking: Boolean(c.allowCouponStacking),
  };
}

/**
 * Every sale an admin has switched on that has not ended yet, indexed by product. Rules that have not started are
 * kept too: `pickRule` checks the dates on every use, so a sale starts and ends on time even from the cache.
 *
 * `fresh: true` skips the cache. Checkout uses it: the order is always priced from the database at that moment.
 */
export async function loadPromotionIndex(opts: { fresh?: boolean; now?: Date } = {}): Promise<PromotionIndex> {
  const nowMs = (opts.now ?? new Date()).getTime();
  if (!opts.fresh && cache && nowMs - cache.loadedAt < CACHE_MS) return cache.index;

  let campaigns;
  try {
    campaigns = await prisma.discountCampaign.findMany({
      where: { status: "Active", endsAt: { gt: new Date(nowMs) } },
      include: { products: { select: { productId: true } } },
    });
  } catch (error: any) {
    // Checkout (fresh) must not guess a price: it fails. Shop pages keep working with the last known sales, or regular
    // prices, rather than failing to show products at all.
    if (opts.fresh) throw error;
    console.error("[pricing] sales could not be loaded; showing", cache ? "the last known sales" : "regular prices", error?.message);
    return cache?.index ?? new Map();
  }
  const index: PromotionIndex = new Map();
  for (const c of campaigns) {
    const rule = toRule(c);
    for (const { productId } of c.products) {
      const list = index.get(productId);
      if (list) list.push(rule);
      else index.set(productId, [rule]);
    }
  }
  cache = { loadedAt: Date.now(), index };
  return index;
}

// ---------------------------------------------------------------------------------------------
// Applying a sale to API responses
// ---------------------------------------------------------------------------------------------

export interface PublicPromotion {
  campaignId: string;
  name: string;
  badgeText: string | null;
  discountType: DiscountType;
  discountValue: number;
  startsAt: string;
  endsAt: string;
  originalPriceMinor: number;
  savingMinor: number;
}

/**
 * Returns a copy of a product with its sale applied: `basePriceMinor` (and every variant price override) become the
 * sale price, `comparePriceMinor` becomes the higher of the stored compare price and the regular price, and a
 * `promotion` block describes the sale. Everything that reads these fields (cards, product page, structured data,
 * the Google feed) then shows the sale with no code of its own. A product without a live sale is returned unchanged.
 */
export function applyPromotion<T extends Record<string, any>>(product: T, index: PromotionIndex, now = new Date()): T {
  if (!product || typeof product.basePriceMinor !== "number") return product;
  const rule = pickRule(index.get(product.id), product.basePriceMinor, now);
  if (!rule) return product;

  const base = product.basePriceMinor;
  const sale = salePriceMinor(base, rule);
  const out: Record<string, any> = {
    ...product,
    basePriceMinor: sale,
    comparePriceMinor: Math.max(typeof product.comparePriceMinor === "number" ? product.comparePriceMinor : 0, base),
    promotion: {
      campaignId: rule.campaignId,
      name: rule.name,
      badgeText: rule.badgeText,
      discountType: rule.discountType,
      discountValue: rule.discountValue,
      startsAt: rule.startsAt.toISOString(),
      endsAt: rule.endsAt.toISOString(),
      originalPriceMinor: base,
      savingMinor: base - sale,
    } satisfies PublicPromotion,
  };
  if (Array.isArray(product.variants)) {
    out.variants = product.variants.map((v: any) =>
      typeof v?.priceOverrideMinor === "number"
        ? { ...v, priceOverrideMinor: salePriceMinor(v.priceOverrideMinor, rule), originalPriceOverrideMinor: v.priceOverrideMinor }
        : v
    );
  }
  return out as T;
}

export async function applyPromotions<T extends Record<string, any>>(products: T[], opts: { now?: Date } = {}): Promise<T[]> {
  if (!Array.isArray(products) || products.length === 0) return products;
  const index = await loadPromotionIndex({ now: opts.now });
  if (index.size === 0) return products;
  const now = opts.now ?? new Date();
  return products.map((p) => applyPromotion(p, index, now));
}

// ---------------------------------------------------------------------------------------------
// Pricing one cart / order line
// ---------------------------------------------------------------------------------------------

export interface LinePrice {
  /** Catalogue price before any sale (variant override, else the product price). */
  originalUnitPriceMinor: number;
  /** Price charged per unit. */
  unitPriceMinor: number;
  promotionDiscountPerUnitMinor: number;
  promotion: PromotionRule | null;
}

export function priceLine(
  variant: { priceOverrideMinor?: number | null },
  product: { id: string; basePriceMinor: number },
  index: PromotionIndex,
  now = new Date()
): LinePrice {
  const original = variant.priceOverrideMinor ?? product.basePriceMinor;
  const rule = pickRule(index.get(product.id), product.basePriceMinor, now);
  if (!rule) return { originalUnitPriceMinor: original, unitPriceMinor: original, promotionDiscountPerUnitMinor: 0, promotion: null };
  const perUnit = discountPerUnit(original, rule);
  return {
    originalUnitPriceMinor: original,
    unitPriceMinor: original - perUnit,
    promotionDiscountPerUnitMinor: perUnit,
    promotion: perUnit > 0 ? rule : null,
  };
}
