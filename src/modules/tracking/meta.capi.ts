import { createHash } from "node:crypto";
import { Router, Request, Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../database/prisma.js";
import { resolveCartOwner } from "../cart/cart.service.js";

/**
 * Meta Conversions API: the server-side twin of the browser Purchase event.
 *
 * - Only for the order's own customer (session or guest cookie), only for orders that really count (not cancelled; an
 *   online order only once paid), and only when the browser reports that the visitor allowed marketing cookies (the
 *   browser calls this right after its own Purchase, which exists only with that consent).
 * - The amount, items and contact hashes come from the stored order, never from the request.
 * - event_id = order number, the same id the browser Purchase uses, so Meta counts the pair once.
 * - Email and phone are sent only as SHA-256 hashes, as Meta requires.
 * - Without META_PIXEL_ID and META_CAPI_TOKEN it does nothing. Sent once per order (idempotency key).
 */

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const normPhone = (p: unknown) => {
  const d = String(p || "").replace(/\D/g, "");
  if (!d) return null;
  return d.length === 10 ? `91${d}` : d.replace(/^0+/, "");
};
const normEmail = (e: unknown) => {
  const v = String(e || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
};

export function capiConfigured() {
  return Boolean(env.META_PIXEL_ID && env.META_CAPI_TOKEN && /^\d+$/.test(env.META_PIXEL_ID));
}

export function buildPurchaseEvent(order: any, ctx: { ip?: string; userAgent?: string; fbp?: string; fbc?: string; url: string; now?: number }) {
  const addr = order.shippingAddress || {};
  const email = normEmail(addr.email || order.user?.email);
  const phone = normPhone(addr.phone);
  const user_data: Record<string, unknown> = {
    ...(email ? { em: [sha(email)] } : {}),
    ...(phone ? { ph: [sha(phone)] } : {}),
    country: [sha("in")],
    ...(ctx.ip ? { client_ip_address: ctx.ip } : {}),
    ...(ctx.userAgent ? { client_user_agent: ctx.userAgent } : {}),
    ...(ctx.fbp ? { fbp: ctx.fbp } : {}),
    ...(ctx.fbc ? { fbc: ctx.fbc } : {}),
    external_id: [sha(String(order.userId || order.guestProfileId || order.id))],
  };
  const items = order.items as Array<{ productSlug: string; quantity: number; unitPriceMinor: number }>;
  return {
    event_name: "Purchase",
    event_time: Math.floor((ctx.now ?? Date.now()) / 1000),
    event_id: order.orderNumber,
    action_source: "website",
    event_source_url: ctx.url,
    user_data,
    custom_data: {
      currency: "INR",
      // goods after discount, same as the browser event
      value: Math.max(0, order.subtotalMinor - order.discountMinor) / 100,
      content_type: "product",
      content_ids: items.map((i) => i.productSlug),
      contents: items.map((i) => ({ id: i.productSlug, quantity: i.quantity, item_price: i.unitPriceMinor / 100 })),
      num_items: items.reduce((s, i) => s + i.quantity, 0),
      order_id: order.orderNumber,
    },
  };
}

export const metaTrackingRouter = Router();

metaTrackingRouter.post("/purchase", async (req: Request, res: Response) => {
  const parsed = z.object({ orderNumber: z.string().trim().regex(/^ST\d{5,}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ status: "error", message: "Invalid order number" });
  if (!capiConfigured()) return res.status(202).json({ status: "success", data: { sent: false, reason: "not-configured" } });
  try {
    const owner = await resolveCartOwner(req as any);
    const where = owner.userId ? { userId: owner.userId } : owner.guestProfileId ? { guestProfileId: owner.guestProfileId } : null;
    if (!where) return res.status(404).json({ status: "error", message: "Order not found" });
    const order = await prisma.order.findFirst({
      where: { orderNumber: parsed.data.orderNumber, deletedAt: null, ...where },
      include: { items: true, user: { select: { email: true } } },
    });
    if (!order) return res.status(404).json({ status: "error", message: "Order not found" });
    const provider = String((order.paymentMethod as any)?.provider || "").toUpperCase();
    const counts =
      order.status !== "Cancelled" &&
      order.paymentStatus !== "Failed" &&
      order.paymentStatus !== "Refunded" &&
      (provider !== "CASHFREE" || order.paymentStatus === "Paid");
    if (!counts) return res.status(202).json({ status: "success", data: { sent: false, reason: "not-eligible" } });

    const key = `meta-capi-purchase:${order.orderNumber}`;
    try {
      await prisma.idempotencyKey.create({
        data: { key, scope: "META_CAPI", requestHash: order.id, responseCode: 200, responseBody: {}, expiresAt: new Date(Date.now() + 7 * 86_400_000) },
      });
    } catch (e: any) {
      if (e?.code === "P2002") return res.status(200).json({ status: "success", data: { sent: false, reason: "already-sent" } });
      throw e;
    }

    const event = buildPurchaseEvent(order, {
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 400),
      fbp: typeof req.cookies?._fbp === "string" ? req.cookies._fbp.slice(0, 100) : undefined,
      fbc: typeof req.cookies?._fbc === "string" ? req.cookies._fbc.slice(0, 200) : undefined,
      url: `${env.APP_URL.replace(/\/$/, "")}/order-confirmation`,
    });
    const r = await fetch(`https://graph.facebook.com/${env.META_GRAPH_API_VERSION || "v21.0"}/${env.META_PIXEL_ID}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: [event],
        access_token: env.META_CAPI_TOKEN,
        ...(env.META_CAPI_TEST_CODE ? { test_event_code: env.META_CAPI_TEST_CODE } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      await prisma.idempotencyKey.deleteMany({ where: { key } }); // allow a later retry
      console.warn("[meta-capi] rejected:", r.status);
      return res.status(202).json({ status: "success", data: { sent: false, reason: "rejected" } });
    }
    return res.json({ status: "success", data: { sent: true } });
  } catch (error: any) {
    console.warn("[meta-capi] failed:", error?.message);
    return res.status(202).json({ status: "success", data: { sent: false, reason: "error" } });
  }
});
