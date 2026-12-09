import "../../test/localDb.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../database/prisma.js";
import { addToCart, createCustomer, createProduct, hoursFromNow, SHIPPING_ADDRESS } from "../../test/fixtures.js";
import { createCampaignSchema } from "./discounts.schema.js";
import { changeDiscountCampaignStatus, createDiscountCampaign, deleteDiscountCampaign, updateDiscountCampaign } from "./discounts.service.js";
import { applyPromotions, invalidatePromotionCache } from "./pricing.js";
import { calculateQuote, placeOrder } from "../orders/orders.service.js";
import { formatCartResponse, getActiveCart } from "../cart/cart.service.js";
import { loadPromotionIndex } from "./pricing.js";

const input = (productIds: string[], over: Record<string, unknown> = {}) =>
  createCampaignSchema.parse({
    name: "Integration Sale",
    discountType: "PERCENTAGE",
    value: 20,
    startsAt: hoursFromNow(-1).toISOString(),
    endsAt: hoursFromNow(48).toISOString(),
    productIds,
    ...over,
  });

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (error: any) {
    return error?.statusCode ?? 500;
  }
};

describe("sales: campaign lifecycle and rules", () => {
  let p1: Awaited<ReturnType<typeof createProduct>>;
  let p2: Awaited<ReturnType<typeof createProduct>>;
  let cheap: Awaited<ReturnType<typeof createProduct>>;

  before(async () => {
    p1 = await createProduct({ priceMinor: 1000000 });
    p2 = await createProduct({ priceMinor: 500000, variants: [{ size: "M" }, { size: "XL", priceOverrideMinor: 600000 }] });
    cheap = await createProduct({ priceMinor: 30000 });
  });

  it("creates a draft that changes no price until it is switched on", async () => {
    const sale = await createDiscountCampaign(input([p1.id]), null);
    assert.equal(sale.status, "Draft");
    invalidatePromotionCache();
    const [priced] = await applyPromotions([{ ...p1 }]);
    assert.equal(priced.basePriceMinor, 1000000);

    const on = await changeDiscountCampaignStatus(sale.id, "activate", sale.version, null);
    assert.equal(on.state, "Live");
    const [live]: any[] = await applyPromotions([{ ...p1 }]);
    assert.equal(live.basePriceMinor, 800000);
    assert.equal(live.comparePriceMinor, 1000000);
    assert.equal(live.promotion.campaignId, sale.id);

    const paused = await changeDiscountCampaignStatus(sale.id, "pause", on.version, null);
    const [back] = await applyPromotions([{ ...p1 }]);
    assert.equal(back.basePriceMinor, 1000000, "a paused sale stops at once on this instance");
    const ended = await changeDiscountCampaignStatus(sale.id, "end", paused.version, null);
    assert.equal(ended.state, "Ended");
    assert.equal(await status(changeDiscountCampaignStatus(sale.id, "activate", ended.version, null)), 409);
    assert.equal(await status(updateDiscountCampaign(sale.id, { ...input([p1.id]), version: ended.version }, null)), 409);
    assert.equal(await status(deleteDiscountCampaign(sale.id)), 409, "only drafts can be deleted");
  });

  it("refuses a second running sale on the same product for overlapping dates", async () => {
    const a = await createDiscountCampaign(input([p2.id]), null);
    await changeDiscountCampaignStatus(a.id, "activate", a.version, null);
    const b = await createDiscountCampaign(input([p2.id], { name: "Overlap Sale" }), null);
    const err: any = await changeDiscountCampaignStatus(b.id, "activate", b.version, null).catch((e) => e);
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, "SALE_OVERLAP");
    // not overlapping in time is fine
    const later = await createDiscountCampaign(input([p2.id], { name: "Later Sale", startsAt: hoursFromNow(72).toISOString(), endsAt: hoursFromNow(96).toISOString() }), null);
    const scheduled = await changeDiscountCampaignStatus(later.id, "activate", later.version, null);
    assert.equal(scheduled.state, "Scheduled");
  });

  it("serialises two admins activating overlapping sales at the same moment: exactly one wins", async () => {
    const product = await createProduct();
    const x = await createDiscountCampaign(input([product.id], { name: "Race X" }), null);
    const y = await createDiscountCampaign(input([product.id], { name: "Race Y" }), null);
    const results = await Promise.all([
      status(changeDiscountCampaignStatus(x.id, "activate", x.version, null)),
      status(changeDiscountCampaignStatus(y.id, "activate", y.version, null)),
    ]);
    assert.deepEqual(results.sort(), [200, 409]);
  });

  it("rejects an edit based on an old version (optimistic locking)", async () => {
    const s = await createDiscountCampaign(input([p1.id], { name: "Versioned" }), null);
    const v2 = await updateDiscountCampaign(s.id, { ...input([p1.id], { name: "Versioned 2" }), version: s.version }, null);
    assert.equal(v2.version, s.version + 1);
    const stale: any = await updateDiscountCampaign(s.id, { ...input([p1.id], { name: "Lost update" }), version: s.version }, null).catch((e) => e);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.code, "STALE_VERSION");
    await deleteDiscountCampaign(s.id);
  });

  it("refuses a fixed discount that would take the cheapest selected price to ₹1 or below", async () => {
    assert.equal(await status(createDiscountCampaign(input([p1.id, cheap.id], { discountType: "FIXED_AMOUNT", value: 300 }), null)), 400);
    assert.equal(await status(createDiscountCampaign(input([p1.id, cheap.id], { discountType: "FIXED_AMOUNT", value: 200 }), null)), 200);
  });

  it("refuses unknown products", async () => {
    assert.equal(await status(createDiscountCampaign(input(["6b1f1f00-0000-4000-8000-00000000dead"]), null)), 400);
  });

  it("enforces the rules in the database too", async () => {
    const bad = prisma.discountCampaign.create({
      data: { name: "Bad", discountType: "PERCENTAGE", discountValue: 95, startsAt: new Date(), endsAt: hoursFromNow(1) },
    });
    await assert.rejects(bad);
    const backwards = prisma.discountCampaign.create({
      data: { name: "Bad", discountType: "PERCENTAGE", discountValue: 10, startsAt: hoursFromNow(2), endsAt: hoursFromNow(1) },
    });
    await assert.rejects(backwards);
  });
});

describe("sales: cart, checkout and order snapshot", () => {
  let product: Awaited<ReturnType<typeof createProduct>>;
  let other: Awaited<ReturnType<typeof createProduct>>;
  let saleId: string;
  let saleVersion: number;
  let customer: Awaited<ReturnType<typeof createCustomer>>;
  const owner = () => ({ userId: customer.id, guestProfileId: null }) as any;

  before(async () => {
    product = await createProduct({ priceMinor: 1000000 });
    other = await createProduct({ priceMinor: 400000 });
    const sale = await createDiscountCampaign(input([product.id], { name: "Checkout Sale", value: 25 }), null);
    const on = await changeDiscountCampaignStatus(sale.id, "activate", sale.version, null);
    saleId = on.id;
    saleVersion = on.version;
    customer = await createCustomer();
    await addToCart(customer.id, product.variants[0].id, 2);
    await addToCart(customer.id, other.variants[0].id, 1);
    await prisma.coupon.upsert({
      where: { code: "TESTTEN" },
      create: { code: "TESTTEN", type: "PERCENTAGE", value: 10, status: "Active" },
      update: { status: "Active", redemptionsCount: 0, maxRedemptions: null, minSubtotalMinor: null },
    });
  });

  it("shows the sale price and the regular price in the cart", async () => {
    const cart = await getActiveCart(owner());
    const formatted: any = formatCartResponse(cart, await loadPromotionIndex({ fresh: true }));
    const line = formatted.items.find((i: any) => i.variantId === product.variants[0].id);
    assert.equal(line.unitPriceMinor, 750000);
    assert.equal(line.originalUnitPriceMinor, 1000000);
    assert.equal(line.promotion.campaignId, saleId);
    assert.equal(formatted.promotionSavingsMinor, 500000);
  });

  it("quotes the sale price and applies a promo code only to items not on a no-stacking sale", async () => {
    const quote: any = await calculateQuote({ owner: owner(), couponCode: "TESTTEN", paymentProvider: "CASHFREE" });
    assert.equal(quote.subtotalMinor, 750000 * 2 + 400000);
    assert.equal(quote.promotionSavingsMinor, 500000);
    assert.equal(quote.discountMinor, 40000, "10% of the ₹4,000 item that is not on sale");
    // GST per piece after the code: sale line 2 x ₹7,500 at 18% = ₹2,700; plain line ₹4,000 - ₹400 = ₹3,600 at 18% = ₹648.
    assert.deepEqual(quote.lineTaxesMinor.slice().sort((a: number, b: number) => a - b), [64800, 270000]);
    assert.equal(quote.taxMinor, 334800);
    assert.equal(quote.totalMinor, 1900000 - 40000 + 334800 + quote.shippingMinor);
  });

  it("refuses a promo code when every item is on a sale that does not allow one", async () => {
    const solo = await createCustomer();
    await addToCart(solo.id, product.variants[1].id, 1);
    const err: any = await calculateQuote({ owner: { userId: solo.id, guestProfileId: null } as any, couponCode: "TESTTEN" }).catch((e) => e);
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /can't be combined/);
  });

  it("refuses the order when the total the customer saw is no longer right", async () => {
    const quote: any = await calculateQuote({ owner: owner(), paymentProvider: "COD" });
    const err: any = await placeOrder(owner(), { paymentMethod: { provider: "COD" }, shippingAddress: SHIPPING_ADDRESS, expectedTotalMinor: quote.totalMinor + 100 }, null).catch((e) => e);
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, "PRICE_CHANGED");
  });

  it("charges the sale price and keeps a full price snapshot on the order", async () => {
    const quote: any = await calculateQuote({ owner: owner(), paymentProvider: "COD" });
    const placed: any = await placeOrder(owner(), { paymentMethod: { provider: "COD" }, shippingAddress: SHIPPING_ADDRESS, expectedTotalMinor: quote.totalMinor }, null);
    assert.equal(placed.statusCode, 201);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.payload.data.order.id }, include: { items: true } });
    assert.equal(order.subtotalMinor, 1900000);
    assert.equal(order.promotionDiscountMinor, 500000);
    // Each line keeps its own GST and the lines add up to the order's GST (18%: both pieces are above ₹2,500).
    assert.equal(order.taxMinor, 342000);
    assert.equal(order.items.reduce((sum, i) => sum + i.taxMinor, 0), order.taxMinor);
    const saleLine = order.items.find((i) => i.productVariantId === product.variants[0].id)!;
    assert.deepEqual(
      [saleLine.unitPriceMinor, saleLine.originalUnitPriceMinor, saleLine.promotionDiscountMinor, saleLine.discountCampaignId, saleLine.discountCampaignName],
      [750000, 1000000, 500000, saleId, "Checkout Sale"]
    );
    const plainLine = order.items.find((i) => i.productVariantId === other.variants[0].id)!;
    assert.deepEqual([plainLine.originalUnitPriceMinor, plainLine.promotionDiscountMinor, plainLine.discountCampaignId], [400000, 0, null]);

    // ending the sale later never rewrites the order
    await changeDiscountCampaignStatus(saleId, "end", saleVersion, null);
    const again = await prisma.orderItem.findUniqueOrThrow({ where: { id: saleLine.id } });
    assert.equal(again.unitPriceMinor, 750000);
  });

  it("charges the regular price once the sale has ended", async () => {
    const later = await createCustomer();
    await addToCart(later.id, product.variants[0].id, 1);
    const quote: any = await calculateQuote({ owner: { userId: later.id, guestProfileId: null } as any });
    assert.equal(quote.subtotalMinor, 1000000);
    assert.equal(quote.promotionSavingsMinor, 0);
  });
});
