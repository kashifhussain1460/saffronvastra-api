import "../test/localDb.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { app } from "../app.js";
import { prisma } from "../database/prisma.js";
import { addToWishlist, createCustomer, createProduct, hoursFromNow, sessionFor, SHIPPING_ADDRESS } from "../test/fixtures.js";

/**
 * End to end over real HTTP (the Express app on a free local port, a local test database):
 * admin creates and switches on a sale -> the storefront shows it -> a customer buys at the sale price -> admin emails
 * the customers who favourited the piece -> the email's tracked link, attribution, unsubscribe and the dashboards.
 * Mail goes to reserved .test addresses, which the mail service records and never delivers.
 */
describe("e2e: sale + sale email over the HTTP API", () => {
  let server: Server;
  let base = "";
  let adminToken = "";
  let buyerToken = "";
  let fanToken = "";
  let fan: Awaited<ReturnType<typeof createCustomer>>;
  let product: Awaited<ReturnType<typeof createProduct>>;
  let saleId = "";
  let emailId = "";

  const call = async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; redirect?: "follow" | "manual" } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: opts.redirect ?? "follow",
      headers: {
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, headers: res.headers };
  };

  before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const admin = await createCustomer({ admin: true });
    adminToken = await sessionFor(admin.id);
    const buyer = await createCustomer();
    buyerToken = await sessionFor(buyer.id);
    fan = await createCustomer({ name: "Meera Shah" });
    fanToken = await sessionFor(fan.id);
    product = await createProduct({ priceMinor: 1200000, title: "E2E Suzani Jacket" });
  });

  after(async () => {
    await new Promise((r) => server.close(r));
  });

  it("keeps every admin endpoint closed to visitors and customers", async () => {
    for (const path of ["/api/v1/admin/discounts", "/api/v1/admin/email-campaigns", "/api/v1/admin/sales/dashboard"]) {
      assert.equal((await call("GET", path)).status, 401, path);
      assert.equal((await call("GET", path, { token: buyerToken })).status, 403, path);
    }
    assert.equal((await call("POST", "/api/v1/admin/discounts", { token: buyerToken, body: {} })).status, 403);
    assert.equal((await call("POST", "/api/v1/internal/cron/email-campaigns")).status, 401);
  });

  it("admin creates a sale (validated) and switches it on", async () => {
    const bad = await call("POST", "/api/v1/admin/discounts", { token: adminToken, body: { name: "x", discountType: "PERCENTAGE", value: 95, startsAt: hoursFromNow(1).toISOString(), endsAt: hoursFromNow(2).toISOString(), productIds: [] } });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.errors.value && bad.json.errors.productIds && bad.json.errors.name);

    const created = await call("POST", "/api/v1/admin/discounts", {
      token: adminToken,
      body: { name: "E2E Winter Sale", badgeText: "Winter Sale", discountType: "PERCENTAGE", value: 25, startsAt: hoursFromNow(-1).toISOString(), endsAt: hoursFromNow(72).toISOString(), productIds: [product.id] },
    });
    assert.equal(created.status, 201);
    saleId = created.json.data.id;
    const on = await call("POST", `/api/v1/admin/discounts/${saleId}/activate`, { token: adminToken, body: { version: created.json.data.version } });
    assert.equal(on.status, 200);
    assert.equal(on.json.data.state, "Live");
    const stale = await call("POST", `/api/v1/admin/discounts/${saleId}/pause`, { token: adminToken, body: { version: created.json.data.version } });
    assert.equal(stale.status, 409, "an action based on an old version is refused");
    // the change is in the audit trail, attributed to the admin
    const audited = await prisma.adminAuditLog.count({ where: { entityType: { contains: "iscount", mode: "insensitive" } } });
    assert.ok(audited >= 2);
  });

  it("the storefront shows the sale price; the admin product screen keeps the stored price", async () => {
    const pub = await call("GET", `/api/v1/products/${product.slug}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.data.basePriceMinor, 900000);
    assert.equal(pub.json.data.comparePriceMinor, 1200000);
    assert.equal(pub.json.data.promotion.badgeText, "Winter Sale");
    const list = await call("GET", `/api/v1/products?search=${encodeURIComponent("E2E Suzani")}`);
    assert.equal(list.json.items[0].basePriceMinor, 900000);
    const adminView = await call("GET", `/api/v1/admin/products/${product.id}`, { token: adminToken });
    assert.equal(adminView.json.data.basePriceMinor, 1200000);
  });

  it("a customer buys at the sale price; a price sent by the browser is ignored", async () => {
    const add = await call("POST", "/api/v1/cart/items", { token: buyerToken, body: { variantId: product.variants[0].id, quantity: 1, unitPriceMinor: 100 } });
    assert.ok([200, 201].includes(add.status), JSON.stringify(add.json));
    const cart = await call("GET", "/api/v1/cart", { token: buyerToken });
    assert.equal(cart.json.data.items[0].unitPriceMinor, 900000);
    assert.equal(cart.json.data.items[0].originalUnitPriceMinor, 1200000);
    const quote = await call("POST", "/api/v1/checkout/quote", { token: buyerToken, body: { paymentProvider: "COD" } });
    assert.equal(quote.status, 200);
    const total = quote.json.data.totalMinor;
    const placed = await call("POST", "/api/v1/checkout", {
      token: buyerToken,
      body: { paymentMethod: { provider: "COD" }, shippingAddress: SHIPPING_ADDRESS, expectedTotalMinor: total, discountMinor: 900000, subtotalMinor: 1 },
    });
    assert.equal(placed.status, 201, JSON.stringify(placed.json));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.json.data.order.id }, include: { items: true } });
    assert.equal(order.totalMinor, total);
    assert.equal(order.discountMinor, 0);
    assert.equal(order.items[0].unitPriceMinor, 900000);
    assert.equal(order.items[0].discountCampaignId, saleId);
  });

  it("a customer syncs favourites and opts in to offers", async () => {
    assert.equal((await call("PUT", `/api/v1/me/wishlist/${product.id}`)).status, 401);
    const fav = await call("PUT", `/api/v1/me/wishlist/${product.id}`, { token: fanToken });
    assert.deepEqual(fav.json.data.productIds, [product.id]);
    const merged = await call("POST", "/api/v1/me/wishlist/merge", { token: fanToken, body: { productIds: [product.id, "6b1f1f00-0000-4000-8000-00000000dead"] } });
    assert.deepEqual(merged.json.data.productIds, [product.id], "unknown ids are ignored, no duplicates");
    assert.equal((await call("GET", "/api/v1/me/marketing-consent", { token: fanToken })).json.data.emailMarketing, false);
    const optIn = await call("PUT", "/api/v1/me/marketing-consent", { token: fanToken, body: { emailMarketing: true } });
    assert.equal(optIn.json.data.emailMarketing, true);
  });

  it("admin previews the audience, sends, and the background worker delivers", async () => {
    const preview = await call("GET", `/api/v1/admin/email-campaigns/audience?discountCampaignId=${saleId}&segment=FAVOURITE`, { token: adminToken });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.data.eligible, 1);
    const created = await call("POST", "/api/v1/admin/email-campaigns", {
      token: adminToken,
      body: { discountCampaignId: saleId, name: "E2E email", subject: "Your favourite is 25% off", headline: "Winter Sale", intro: "Hand embroidered in Jaipur.", segment: "FAVOURITE" },
    });
    assert.equal(created.status, 201);
    emailId = created.json.data.id;
    const test = await call("POST", `/api/v1/admin/email-campaigns/${emailId}/test`, { token: adminToken, body: { to: "someone-else@example.com" } });
    assert.equal(test.status, 200);
    assert.ok(test.json.data.to.endsWith("@example.test"), "a test only goes to the admin's own address");

    const sent = await call("POST", `/api/v1/admin/email-campaigns/${emailId}/send`, { token: adminToken, body: {} });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.data.recipientCount, 1);
    let detail: any;
    for (let i = 0; i < 40; i++) {
      detail = (await call("GET", `/api/v1/admin/email-campaigns/${emailId}`, { token: adminToken })).json.data;
      if (detail.status === "Completed") break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(detail.status, "Completed");
    // reserved test address: recorded in the email log, not handed to a mail server
    const message = await prisma.emailMessage.findFirstOrThrow({ where: { template: "sale-campaign", to: fan.email } });
    assert.ok(message.html.includes("₹9,000") && message.html.includes("Hello Meera,"));
    assert.equal(await call("POST", `/api/v1/admin/email-campaigns/${emailId}/send`, { token: adminToken, body: {} }).then((r) => r.status), 409, "cannot be sent twice");
  });

  it("tracks clicks and opens, attributes the order, and unsubscribes in one click", async () => {
    const recipient = await prisma.emailCampaignRecipient.findFirstOrThrow({ where: { emailCampaignId: emailId } });
    const evil = await call("GET", `/api/v1/email/c/${recipient.token}?u=${encodeURIComponent("https://evil.example/")}`, { redirect: "manual" });
    assert.equal(evil.status, 302);
    assert.match(evil.headers.get("location")!, /^http:\/\/localhost:3000\/\?utm_source=email/);

    const click = await call("GET", `/api/v1/email/c/${recipient.token}?u=${encodeURIComponent(`/products/${product.slug}`)}`, { redirect: "manual" });
    assert.equal(click.status, 302);
    assert.ok(click.headers.get("location")!.startsWith(`http://localhost:3000/products/${product.slug}?utm_source=email`));
    const cookie = click.headers.get("set-cookie")!;
    assert.match(cookie, /sv_ec=[a-f0-9]{64}.*HttpOnly/i);
    const pixel = await call("GET", `/api/v1/email/o/${recipient.token}.gif`);
    assert.equal(pixel.headers.get("content-type"), "image/gif");

    // the customer buys after clicking: the order is credited to the email
    await call("POST", "/api/v1/cart/items", { token: fanToken, body: { variantId: product.variants[1].id, quantity: 1 } });
    const quote = await call("POST", "/api/v1/checkout/quote", { token: fanToken, body: { paymentProvider: "COD" } });
    const placed = await call("POST", "/api/v1/checkout", {
      token: fanToken,
      headers: { cookie: cookie.split(";")[0] },
      body: { paymentMethod: { provider: "COD" }, shippingAddress: SHIPPING_ADDRESS, expectedTotalMinor: quote.json.data.totalMinor },
    });
    assert.equal(placed.status, 201, JSON.stringify(placed.json));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.json.data.order.id } });
    assert.equal(order.emailCampaignId, emailId);

    // a GET (e.g. a link scanner) never unsubscribes; the one-click POST does
    const get = await call("GET", `/api/v1/email/unsubscribe/${recipient.token}`, { redirect: "manual" });
    assert.equal(get.status, 302);
    assert.equal(await prisma.emailSuppression.count({ where: { email: fan.email } }), 0);
    const oneClick = await fetch(`${base}/api/v1/email/unsubscribe/${recipient.token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    assert.equal(oneClick.status, 200);
    assert.equal(await prisma.emailSuppression.count({ where: { email: fan.email } }), 1);
    assert.equal((await call("GET", "/api/v1/me/marketing-consent", { token: fanToken })).json.data.emailMarketing, false);
  });

  it("reports the results on the campaign and the sales dashboard", async () => {
    await new Promise((r) => setTimeout(r, 300)); // conversion is recorded in the background
    const detail = (await call("GET", `/api/v1/admin/email-campaigns/${emailId}`, { token: adminToken })).json.data;
    assert.equal(detail.engagement.clicked, 1);
    assert.equal(detail.engagement.opened, 1);
    assert.equal(detail.engagement.orders, 1);
    assert.equal(detail.engagement.unsubscribed, 1);
    const recipients = await call("GET", `/api/v1/admin/email-campaigns/${emailId}/recipients`, { token: adminToken });
    assert.equal(recipients.json.data.length, 1);
    assert.ok(recipients.json.data[0].convertedAt);

    const dash = await call("GET", "/api/v1/admin/sales/dashboard?days=30", { token: adminToken });
    assert.equal(dash.status, 200);
    assert.ok(dash.json.data.kpis.saleOrders >= 2);
    assert.ok(dash.json.data.kpis.emailOrders >= 1);
    assert.ok(dash.json.data.campaigns.some((c: any) => c.id === saleId && c.orders >= 2));
    const sale = await call("GET", `/api/v1/admin/discounts/${saleId}`, { token: adminToken });
    assert.ok(sale.json.data.performance.orders >= 2);
    assert.equal(sale.json.data.products[0].salePrice, 9000);
  });
});
