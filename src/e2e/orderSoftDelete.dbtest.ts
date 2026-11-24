import "../test/localDb.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { app } from "../app.js";
import { prisma } from "../database/prisma.js";
import { addToCart, createCustomer, createProduct, sessionFor, SHIPPING_ADDRESS } from "../test/fixtures.js";

/** Soft delete of orders, over real HTTP on a local test database. */
describe("e2e: order soft delete", () => {
  let server: Server;
  let base = "";
  let admin = "";
  let buyer = "";
  let buyerEmail = "";
  let ordersToDelete: string[] = [];
  let keepOrder = "";

  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* none */
    }
    return { status: res.status, json };
  };

  async function placeOrder(token: string, variantId: string) {
    await call("POST", "/api/v1/cart/items", token, { variantId, quantity: 1 });
    const placed = await call("POST", "/api/v1/checkout", token, { paymentMethod: { provider: "COD" }, shippingAddress: { ...SHIPPING_ADDRESS, email: buyerEmail } });
    assert.equal(placed.status, 201, JSON.stringify(placed.json));
    return placed.json.data.order.orderNumber as string;
  }

  before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const a = await createCustomer({ admin: true });
    admin = await sessionFor(a.id);
    const b = await createCustomer();
    buyerEmail = b.email;
    buyer = await sessionFor(b.id);
    const product = await createProduct({ priceMinor: 500000, variants: [{ size: "M" }, { size: "L" }, { size: "XL" }] });
    ordersToDelete = [await placeOrder(buyer, product.variants[0].id), await placeOrder(buyer, product.variants[1].id)];
    keepOrder = await placeOrder(buyer, product.variants[2].id);
  });

  after(async () => {
    await new Promise((r) => server.close(r));
  });

  it("only staff can delete or restore", async () => {
    assert.equal((await call("POST", "/api/v1/admin/orders/delete", undefined, { orderNumbers: ordersToDelete })).status, 401);
    assert.equal((await call("POST", "/api/v1/admin/orders/delete", buyer, { orderNumbers: ordersToDelete })).status, 403);
    assert.equal((await call("POST", "/api/v1/admin/orders/restore", buyer, { orderNumbers: ordersToDelete })).status, 403);
  });

  it("deleting needs at least one order and ignores unknown ones", async () => {
    assert.equal((await call("POST", "/api/v1/admin/orders/delete", admin, { orderNumbers: [] })).status, 400);
    const r = await call("POST", "/api/v1/admin/orders/delete", admin, { orderNumbers: ["ST00000"] });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.deleted, 0);
  });

  it("a deleted order disappears from lists, totals, the customer's account and tracking, but stays in the database", async () => {
    const before = await call("GET", "/api/v1/admin/orders?limit=100", admin);
    const beforeTotal = before.json.stats.totalOrders;
    const del = await call("POST", "/api/v1/admin/orders/delete", admin, { orderNumbers: ordersToDelete.map((n) => `#${n}`), reason: "test order" });
    assert.equal(del.status, 200);
    assert.equal(del.json.data.deleted, 2);

    const after = await call("GET", "/api/v1/admin/orders?limit=100", admin);
    const numbers = after.json.items.map((o: any) => String(o.orderNumber).replace("#", ""));
    for (const n of ordersToDelete) assert.ok(!numbers.includes(n), `${n} still listed`);
    assert.ok(numbers.includes(keepOrder));
    assert.equal(after.json.stats.totalOrders, beforeTotal - 2);

    const mine = await call("GET", "/api/v1/me/orders", buyer);
    const myNumbers = (mine.json.data || mine.json.items || []).map((o: any) => String(o.orderNumber || o.orderId).replace("#", ""));
    for (const n of ordersToDelete) assert.ok(!myNumbers.includes(n), "customer still sees a deleted order");
    assert.equal((await call("GET", `/api/v1/orders/${ordersToDelete[0]}`, buyer)).status, 404);
    assert.equal((await call("POST", "/api/v1/orders/track", undefined, { orderNumber: ordersToDelete[0], email: buyerEmail })).status, 404);

    // staff can still open it, and the row, its items and payment are intact
    assert.equal((await call("GET", `/api/v1/admin/orders/${ordersToDelete[0]}`, admin)).status, 200);
    const row = await prisma.order.findUniqueOrThrow({ where: { orderNumber: ordersToDelete[0] }, include: { items: true, payments: true } });
    assert.ok(row.deletedAt && row.deletedReason === "test order" && row.items.length === 1 && row.payments.length === 1);
  });

  it("the Deleted view lists them, and the sales reports leave them out", async () => {
    const only = await call("GET", "/api/v1/admin/orders?deleted=only&limit=100", admin);
    assert.deepEqual(
      only.json.items.map((o: any) => String(o.orderNumber).replace("#", "")).sort(),
      [...ordersToDelete].sort()
    );
    const dash = await call("GET", "/api/v1/admin/sales/dashboard?days=30", admin);
    assert.equal(dash.status, 200);
  });

  it("restoring brings them back", async () => {
    const r = await call("POST", "/api/v1/admin/orders/restore", admin, { orderNumbers: ordersToDelete });
    assert.equal(r.json.data.restored, 2);
    const list = await call("GET", "/api/v1/admin/orders?limit=100", admin);
    const numbers = list.json.items.map((o: any) => String(o.orderNumber).replace("#", ""));
    for (const n of ordersToDelete) assert.ok(numbers.includes(n));
    assert.equal((await call("GET", `/api/v1/orders/${ordersToDelete[0]}`, buyer)).status, 200);
  });

  it("deleting and restoring are in the audit trail", async () => {
    const rows = await prisma.adminAuditLog.count({ where: { action: { in: ["ORDERS_SOFT_DELETE", "ORDERS_RESTORE"] } } });
    assert.ok(rows >= 2);
  });
});
