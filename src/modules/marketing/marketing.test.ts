import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeRedirectPath } from "./tracking.router.js";
import { retryDelayMs } from "./emailWorker.js";
import { saleCampaignEmail, trackedUrl } from "./campaignEmail.js";

describe("click redirect target", () => {
  it("keeps paths on this site", () => {
    assert.equal(safeRedirectPath("/products/velvet-jacket"), "/products/velvet-jacket");
    assert.equal(safeRedirectPath("/collections?sort=new#top"), "/collections?sort=new#top");
  });

  it("refuses anything that could leave the site", () => {
    for (const bad of ["https://evil.example/", "//evil.example/x", "/\\evil.example", "javascript:alert(1)", "evil.example", "/x\r\nSet-Cookie: a=b", "", null, 42]) {
      assert.equal(safeRedirectPath(bad as any), "/", String(bad));
    }
    assert.equal(safeRedirectPath("/" + "a".repeat(600)), "/");
  });
});

describe("retry backoff", () => {
  it("waits longer after each failure", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => retryDelayMs(n) / 60_000), [1, 5, 15, 30, 60, 60]);
  });
});

describe("sale email", () => {
  const token = "a".repeat(64);
  const email = saleCampaignEmail({
    subject: "Sale on your favourite",
    headline: "Sale <script>alert(1)</script>",
    intro: "Hello & welcome\n\n<b>bold?</b>",
    firstName: "Asha",
    saleName: "Festive",
    endsAt: "2026-11-27T00:00:00.000Z",
    source: "CART",
    token,
    products: [{ title: 'Jacket "Rose" <img src=x>', slug: "jacket-rose", image: "/uploads/a.jpg", priceMinor: 1000000, salePriceMinor: 800000 }],
  });

  it("escapes everything that came from an admin or the catalogue", () => {
    assert.ok(!email.html.includes("<script>"));
    assert.ok(!email.html.includes("<b>bold?</b>"));
    assert.ok(!email.html.includes("<img src=x>"));
    assert.ok(email.html.includes("&lt;script&gt;"));
  });

  it("links through the click tracker and carries the open pixel", () => {
    assert.ok(email.html.includes(trackedUrl(token, "/products/jacket-rose").replace(/&/g, "&amp;")));
    assert.ok(email.html.includes(`/api/v1/email/o/${token}.gif`));
    assert.ok(email.text.includes("₹8,000"));
  });

  it("has a one-click unsubscribe header and a visible unsubscribe link", () => {
    assert.equal(email.headers?.["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.ok(email.headers?.["List-Unsubscribe"]?.includes(`/api/v1/email/unsubscribe/${token}`));
    assert.ok(email.html.includes(`/email/unsubscribe?token=${token}`));
  });

  it("explains why the customer received it", () => {
    assert.ok(email.html.includes("waiting in your bag"));
  });
});
