import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { couponTargetItems, evaluateCoupon, type CouponRow } from "./coupons.service.js";

const coupon = (over: Partial<CouponRow>): CouponRow =>
  ({
    id: "c",
    code: "TEST",
    type: "PERCENTAGE",
    value: 20,
    startsAt: null,
    endsAt: null,
    maxRedemptions: null,
    redemptionsCount: 0,
    description: null,
    minSubtotalMinor: null,
    status: "Active",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as CouponRow;

const jacket = { lineTotalMinor: 2_949_00, product: { title: "Black Velvet Jacket", slug: "black-velvet-jacket", category: { slug: "suzani-jackets", name: "Suzani Jackets" } } };
const vest = { lineTotalMinor: 2_299_00, product: { title: "Olive Vest", slug: "olive-vest", category: { slug: "suzani-waists", name: "Suzani Waistcoats & Vests" } } };

describe("couponTargetItems", () => {
  it("an order-wide coupon covers every line", () => {
    assert.deepEqual(couponTargetItems(coupon({ code: "FIRSTORDER" }), [jacket, vest]), [jacket, vest]);
  });

  it("a product-tagged coupon covers only the matching lines, the same ones evaluateCoupon prices", () => {
    const c = coupon({ description: "10% off jackets [product:jacket]", value: 10 });
    assert.deepEqual(couponTargetItems(c, [jacket, vest]), [jacket]);
    assert.equal(evaluateCoupon(c, jacket.lineTotalMinor + vest.lineTotalMinor, { items: [jacket, vest] }), 294_90);
  });

  it("a disabled coupon is refused", () => {
    assert.throws(() => evaluateCoupon(coupon({ status: "Disabled" }), 2_949_00), /no longer active/);
  });
});
