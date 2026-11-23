import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCampaignSchema, toStoredDiscount, updateCampaignSchema } from "./discounts.schema.js";

const P1 = "6b1f1f00-0000-4000-8000-000000000001";
const P2 = "6b1f1f00-0000-4000-8000-000000000002";
const valid = {
  name: "Festive Sale",
  discountType: "PERCENTAGE",
  value: 20,
  startsAt: "2026-11-20T10:00:00.000Z",
  endsAt: "2026-11-27T10:00:00.000Z",
  productIds: [P1, P2],
};

const errorsOf = (input: unknown, schema = createCampaignSchema) => {
  const r = schema.safeParse(input);
  return r.success ? {} : (r.error.flatten().fieldErrors as Record<string, string[]>);
};

describe("sale input validation", () => {
  it("accepts a valid percentage sale and trims text", () => {
    const r = createCampaignSchema.parse({ ...valid, name: "  Festive Sale  ", badgeText: "  " });
    assert.equal(r.name, "Festive Sale");
    assert.equal(r.badgeText, null);
    assert.equal(r.allowCouponStacking, false);
    assert.ok(r.startsAt instanceof Date);
  });

  it("limits a percentage to 1-90", () => {
    assert.ok(errorsOf({ ...valid, value: 0 }).value);
    assert.ok(errorsOf({ ...valid, value: 91 }).value);
    assert.ok(errorsOf({ ...valid, value: 12.5 }).value);
  });

  it("allows a maximum only for percentage sales", () => {
    assert.deepEqual(errorsOf({ ...valid, maxDiscount: 500 }), {});
    assert.ok(errorsOf({ ...valid, discountType: "FIXED_AMOUNT", value: 500, maxDiscount: 100 }).maxDiscount);
  });

  it("requires the end after the start and at most a year apart", () => {
    assert.ok(errorsOf({ ...valid, endsAt: valid.startsAt }).endsAt);
    assert.ok(errorsOf({ ...valid, endsAt: "2028-01-01T00:00:00.000Z" }).endsAt);
    assert.ok(errorsOf({ ...valid, startsAt: "not a date" }).startsAt);
  });

  it("requires products, as unique UUIDs", () => {
    assert.ok(errorsOf({ ...valid, productIds: [] }).productIds);
    assert.ok(errorsOf({ ...valid, productIds: [P1, P1] }).productIds);
    assert.ok(errorsOf({ ...valid, productIds: ["1; DROP TABLE products"] }).productIds);
  });

  it("rejects an unknown discount type", () => {
    assert.ok(errorsOf({ ...valid, discountType: "BOGO" }).discountType);
  });

  it("needs the version on update", () => {
    assert.ok(errorsOf(valid, updateCampaignSchema as any).version);
    assert.deepEqual(errorsOf({ ...valid, version: 3 }, updateCampaignSchema as any), {});
  });

  it("stores rupees as paise and percentages as they are", () => {
    assert.deepEqual(toStoredDiscount({ discountType: "FIXED_AMOUNT", value: 500, maxDiscount: null }), {
      discountType: "FIXED_AMOUNT",
      discountValue: 50000,
      maxDiscountMinor: null,
    });
    assert.deepEqual(toStoredDiscount({ discountType: "PERCENTAGE", value: 15, maxDiscount: 1000 }), {
      discountType: "PERCENTAGE",
      discountValue: 15,
      maxDiscountMinor: 100000,
    });
  });
});
