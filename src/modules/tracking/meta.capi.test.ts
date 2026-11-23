import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildPurchaseEvent } from "./meta.capi.js";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const order = {
  id: "o1",
  orderNumber: "ST12345",
  userId: "u1",
  subtotalMinor: 1200000,
  discountMinor: 100000,
  shippingAddress: { email: " Asha@Example.COM ", phone: "98765 43210" },
  items: [{ productSlug: "velvet-jacket", quantity: 2, unitPriceMinor: 600000 }],
};

describe("Meta Conversions API purchase event", () => {
  const e: any = buildPurchaseEvent(order, { url: "https://x.test/order-confirmation", ip: "1.2.3.4", userAgent: "UA", now: 1_700_000_000_000 });

  it("uses the order number as the event id (de-duplication with the browser event)", () => {
    assert.equal(e.event_id, "ST12345");
    assert.equal(e.event_name, "Purchase");
    assert.equal(e.event_time, 1_700_000_000);
  });

  it("takes the value from the stored order, in rupees, after discount", () => {
    assert.equal(e.custom_data.value, 11000);
    assert.equal(e.custom_data.currency, "INR");
    assert.equal(e.custom_data.num_items, 2);
    assert.deepEqual(e.custom_data.contents, [{ id: "velvet-jacket", quantity: 2, item_price: 6000 }]);
  });

  it("sends email and phone only as normalised SHA-256 hashes", () => {
    assert.deepEqual(e.user_data.em, [sha("asha@example.com")]);
    assert.deepEqual(e.user_data.ph, [sha("919876543210")]);
    assert.ok(!JSON.stringify(e).includes("Asha@"));
    assert.ok(!JSON.stringify(e).includes("9876543210\""));
  });

  it("copes with missing contact details", () => {
    const x: any = buildPurchaseEvent({ ...order, shippingAddress: {} }, { url: "u" });
    assert.equal(x.user_data.em, undefined);
    assert.equal(x.user_data.ph, undefined);
  });
});
