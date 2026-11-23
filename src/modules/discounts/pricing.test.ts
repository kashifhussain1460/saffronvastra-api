import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyPromotion, discountPerUnit, isLive, pickRule, priceLine, salePriceMinor, type PromotionIndex, type PromotionRule } from "./pricing.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const rule = (over: Partial<PromotionRule> = {}): PromotionRule => ({
  campaignId: "c1",
  name: "Festive Sale",
  badgeText: "Sale",
  discountType: "PERCENTAGE",
  discountValue: 20,
  maxDiscountMinor: null,
  startsAt: new Date("2026-11-19T00:00:00.000Z"),
  endsAt: new Date("2026-11-25T00:00:00.000Z"),
  allowCouponStacking: false,
  ...over,
});

describe("discountPerUnit", () => {
  it("takes a percentage and rounds the saving down to whole rupees", () => {
    assert.equal(discountPerUnit(1149900, rule()), 229900); // 20% of ₹11,499 = ₹2,299.80 -> ₹2,299
    assert.equal(salePriceMinor(1149900, rule()), 920000);
  });

  it("caps a percentage saving at the maximum discount", () => {
    assert.equal(discountPerUnit(1000000, rule({ maxDiscountMinor: 50000 })), 50000);
  });

  it("takes a fixed amount per unit", () => {
    assert.equal(discountPerUnit(250000, rule({ discountType: "FIXED_AMOUNT", discountValue: 50000 })), 50000);
  });

  it("never takes a price below ₹1", () => {
    assert.equal(salePriceMinor(30000, rule({ discountType: "FIXED_AMOUNT", discountValue: 90000 })), 100);
    assert.equal(discountPerUnit(100, rule()), 0);
  });

  it("ignores impossible input instead of producing a negative or fractional price", () => {
    assert.equal(discountPerUnit(150050.5, rule()), 0);
    assert.equal(discountPerUnit(100000, rule({ discountValue: 0 })), 0);
    assert.equal(discountPerUnit(100000, rule({ discountValue: -5 })), 0);
    assert.equal(discountPerUnit(100000, rule({ discountValue: 150 })), 90000); // a bad percentage is held at 90%
  });
});

describe("isLive / pickRule", () => {
  it("is live from the start (inclusive) to the end (exclusive)", () => {
    const r = rule({ startsAt: NOW, endsAt: new Date(NOW.getTime() + 1000) });
    assert.equal(isLive(r, NOW), true);
    assert.equal(isLive(r, new Date(NOW.getTime() + 1000)), false);
    assert.equal(isLive(r, new Date(NOW.getTime() - 1)), false);
  });

  it("returns null when nothing is live", () => {
    assert.equal(pickRule([rule({ startsAt: new Date("2026-12-01"), endsAt: new Date("2026-12-05") })], 100000, NOW), null);
    assert.equal(pickRule(undefined, 100000, NOW), null);
  });

  it("gives the customer the larger saving when two sales overlap, independent of order", () => {
    const small = rule({ campaignId: "a", discountValue: 10 });
    const big = rule({ campaignId: "b", discountValue: 30 });
    assert.equal(pickRule([small, big], 100000, NOW)?.campaignId, "b");
    assert.equal(pickRule([big, small], 100000, NOW)?.campaignId, "b");
  });

  it("breaks ties by the sale ending first, then by id", () => {
    const later = rule({ campaignId: "a", endsAt: new Date("2026-11-30") });
    const sooner = rule({ campaignId: "z", endsAt: new Date("2026-11-24") });
    assert.equal(pickRule([later, sooner], 100000, NOW)?.campaignId, "z");
    const x = rule({ campaignId: "x" });
    const y = rule({ campaignId: "y" });
    assert.equal(pickRule([y, x], 100000, NOW)?.campaignId, "x");
  });
});

describe("applyPromotion", () => {
  const product = {
    id: "p1",
    title: "Velvet jacket",
    basePriceMinor: 1000000,
    comparePriceMinor: null as number | null,
    variants: [
      { id: "v1", size: "M", priceOverrideMinor: null },
      { id: "v2", size: "XL", priceOverrideMinor: 1200000 },
    ],
  };
  const index: PromotionIndex = new Map([["p1", [rule()]]]);

  it("puts the sale price in basePriceMinor and the regular price in comparePriceMinor", () => {
    const out: any = applyPromotion(product, index, NOW);
    assert.equal(out.basePriceMinor, 800000);
    assert.equal(out.comparePriceMinor, 1000000);
    assert.equal(out.promotion.savingMinor, 200000);
    assert.equal(out.promotion.originalPriceMinor, 1000000);
    assert.equal(out.variants[0].priceOverrideMinor, null);
    assert.equal(out.variants[1].priceOverrideMinor, 960000);
    assert.equal(out.variants[1].originalPriceOverrideMinor, 1200000);
  });

  it("keeps a higher stored compare price", () => {
    const out: any = applyPromotion({ ...product, comparePriceMinor: 1500000 }, index, NOW);
    assert.equal(out.comparePriceMinor, 1500000);
  });

  it("does not change the input object", () => {
    applyPromotion(product, index, NOW);
    assert.equal(product.basePriceMinor, 1000000);
    assert.equal(product.variants[1].priceOverrideMinor, 1200000);
  });

  it("returns a product without a live sale unchanged", () => {
    assert.equal(applyPromotion(product, new Map(), NOW), product);
    assert.equal(applyPromotion(product, index, new Date("2026-12-01")), product);
  });
});

describe("priceLine", () => {
  const index: PromotionIndex = new Map([["p1", [rule({ discountType: "FIXED_AMOUNT", discountValue: 100000 })]]]);

  it("prices a variant override with the product's sale", () => {
    const line = priceLine({ priceOverrideMinor: 1200000 }, { id: "p1", basePriceMinor: 1000000 }, index, NOW);
    assert.deepEqual(
      { original: line.originalUnitPriceMinor, unit: line.unitPriceMinor, saving: line.promotionDiscountPerUnitMinor, sale: line.promotion?.campaignId },
      { original: 1200000, unit: 1100000, saving: 100000, sale: "c1" }
    );
  });

  it("charges the catalogue price when the product is not on sale", () => {
    const line = priceLine({ priceOverrideMinor: null }, { id: "p2", basePriceMinor: 500000 }, index, NOW);
    assert.equal(line.unitPriceMinor, 500000);
    assert.equal(line.promotion, null);
  });
});
