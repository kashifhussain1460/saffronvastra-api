import { randomInt } from "node:crypto";
import { prisma } from "../../database/prisma.js";
import { sendEmail } from "../email/email.service.js";
import {
  BRAND,
  button,
  escapeHtml,
  heading,
  layout,
  paragraph,
  rupees,
  siteUrl,
  subheading,
} from "../email/email.layout.js";

// A cart is "abandoned" if it has at least one item, belongs to a known user,
// is still ACTIVE, and hasn't been updated in more than ABANDONED_AFTER_HOURS hours.
const ABANDONED_AFTER_HOURS = 2;

export interface AbandonedCartItem {
  productTitle: string;
  variantSize: string | null;
  variantColour: string | null;
  quantity: number;
  unitPriceMinor: number;
  imageUrl: string | null;
}

export interface AbandonedCart {
  cartId: string;
  userId: string;
  email: string;
  displayName: string | null;
  cartTotalMinor: number;
  itemCount: number;
  idleHours: number;
  updatedAt: string;
  items: AbandonedCartItem[];
  recoverySentAt: string | null;
}

export async function getAbandonedCarts(minIdleHours = ABANDONED_AFTER_HOURS): Promise<AbandonedCart[]> {
  const hours = Math.max(1, Math.floor(minIdleHours));
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);

  const carts = await prisma.cart.findMany({
    where: {
      status: "ACTIVE",
      userId: { not: null },
      updatedAt: { lt: cutoff },
      items: { some: {} },
    },
    include: {
      items: {
        include: {
          variant: {
            include: {
              product: {
                select: { title: true, images: { take: 1, select: { url: true } } },
              },
            },
          },
        },
      },
      user: {
        select: {
          id: true,
          email: true,
          profile: { select: { displayName: true } },
        },
      },
    },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });

  const cartIds = carts.map((c) => c.id);
  const recoveryEmails = cartIds.length
    ? await prisma.emailMessage.findMany({
        where: { template: "cart-recovery", relatedId: { in: cartIds }, status: "Sent" },
        select: { relatedId: true, sentAt: true },
        orderBy: { sentAt: "desc" },
      })
    : [];
  const lastSentByCart = new Map<string, Date>();
  for (const e of recoveryEmails) {
    if (e.relatedId && e.sentAt && !lastSentByCart.has(e.relatedId)) {
      lastSentByCart.set(e.relatedId, e.sentAt);
    }
  }

  return carts
    .filter((c: any) => c.user && c.items.length > 0)
    .map((c: any) => {
      const cartTotalMinor = c.items.reduce(
        (sum: number, it: any) => sum + it.unitPriceSnapshotMinor * it.quantity,
        0
      );
      const idleMs = Date.now() - new Date(c.updatedAt).getTime();
      const idleHours = Math.floor(idleMs / (1000 * 60 * 60));
      const sent = lastSentByCart.get(c.id);
      return {
        cartId: c.id,
        userId: c.userId!,
        email: c.user.email,
        displayName: c.user.profile?.displayName ?? null,
        cartTotalMinor,
        itemCount: c.items.reduce((s: number, it: any) => s + it.quantity, 0),
        idleHours,
        updatedAt: new Date(c.updatedAt).toISOString(),
        recoverySentAt: sent ? sent.toISOString() : null,
        items: c.items.map((it: any) => ({
          productTitle: it.variant.product.title,
          variantSize: it.variant.size ?? null,
          variantColour: it.variant.colourName ?? null,
          quantity: it.quantity,
          unitPriceMinor: it.unitPriceSnapshotMinor,
          imageUrl: it.variant.product.images?.[0]?.url ?? null,
        })),
      };
    });
}

function generateCouponCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "BACK";
  for (let i = 0; i < 8; i++) code += chars[randomInt(chars.length)];
  return code;
}

export interface SendRecoveryResult {
  success: boolean;
  couponCode?: string;
  error?: string;
}

const RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 h between recovery emails per cart

export async function sendCartRecoveryEmail(
  cartId: string,
  opts: { sendCoupon?: boolean; discountPercent?: number; existingCouponCode?: string }
): Promise<SendRecoveryResult> {
  const cart = await prisma.cart.findFirst({
    where: { id: cartId, status: "ACTIVE", userId: { not: null } },
    include: {
      items: {
        include: {
          variant: {
            include: {
              product: { select: { title: true, slug: true } },
            },
          },
        },
      },
      user: {
        select: {
          id: true,
          email: true,
          profile: { select: { displayName: true } },
        },
      },
    },
  });

  if (!cart || !cart.user) {
    return { success: false, error: "Cart not found or already converted." };
  }

  if (!cart.items.length) {
    return { success: false, error: "Cart has no items." };
  }

  // Respect email suppressions (unsubscribed, bounced, etc.)
  const suppressed = await prisma.emailSuppression.findUnique({
    where: { email: cart.user.email.toLowerCase() },
  });
  if (suppressed) {
    return { success: false, error: `Email suppressed (${suppressed.reason.toLowerCase()}). Cannot send.` };
  }

  // Prevent spamming: check for a recent recovery email on this cart
  const recentSend = await prisma.emailMessage.findFirst({
    where: {
      template: "cart-recovery",
      relatedId: cartId,
      status: "Sent",
      sentAt: { gt: new Date(Date.now() - RECOVERY_COOLDOWN_MS) },
    },
  });
  if (recentSend) {
    return { success: false, error: "A recovery email was sent for this cart in the last 24 hours." };
  }

  const sendCoupon = opts.sendCoupon !== false;
  let couponCode: string | undefined;
  const discountPercent = Math.min(50, Math.max(1, Math.floor(opts.discountPercent ?? 10)));

  if (sendCoupon) {
    if (opts.existingCouponCode) {
      couponCode = opts.existingCouponCode.toUpperCase().trim();
    } else {
      couponCode = generateCouponCode();
      const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72 h
      await prisma.coupon.create({
        data: {
          code: couponCode,
          type: "PERCENTAGE",
          value: discountPercent,
          maxRedemptions: 1,
          endsAt: expiresAt,
          description: `Cart recovery – auto-generated for ${cart.user.email}`,
          status: "Active",
        },
      });
    }
  }

  const name = cart.user.profile?.displayName ?? cart.user.email.split("@")[0];
  const cartTotal = cart.items.reduce(
    (s: number, it: any) => s + it.unitPriceSnapshotMinor * it.quantity,
    0
  );

  const itemsHtml = cart.items
    .map((it: any) => {
      const title = escapeHtml(it.variant.product.title);
      const variant = [
        (it.variant as any).size,
        (it.variant as any).colourName,
      ]
        .filter(Boolean)
        .join(" · ");
      return `<tr>
        <td style="padding:8px 0;font-family:${BRAND.font};font-size:14px;color:${BRAND.ink};">
          ${title}${variant ? `<br><span style="color:${BRAND.muted};font-size:12px;">${escapeHtml(variant)}</span>` : ""}
        </td>
        <td style="padding:8px 0;font-family:${BRAND.font};font-size:14px;color:${BRAND.ink};text-align:right;">
          ${rupees(it.unitPriceSnapshotMinor)} × ${it.quantity}
        </td>
      </tr>`;
    })
    .join("");

  const itemsTable = `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:16px 0;">
    ${itemsHtml}
    <tr><td colspan="2" style="border-top:1px solid ${BRAND.line};padding-top:8px;"></td></tr>
    <tr>
      <td style="padding:8px 0;font-family:${BRAND.font};font-size:15px;font-weight:${BRAND.weightStrong};color:${BRAND.ink};">Total</td>
      <td style="padding:8px 0;font-family:${BRAND.font};font-size:15px;font-weight:${BRAND.weightStrong};color:${BRAND.ink};text-align:right;">${rupees(cartTotal)}</td>
    </tr>
  </table>`;

  const couponBlock = couponCode
    ? `<div style="margin:24px 0;padding:16px;background:${BRAND.surfaceMuted};border:1px dashed ${BRAND.line};border-radius:8px;text-align:center;">
        <p style="margin:0 0 6px;font-family:${BRAND.font};font-size:13px;color:${BRAND.muted};">Use coupon code at checkout</p>
        <p style="margin:0;font-family:${BRAND.font};font-size:22px;font-weight:${BRAND.weightStrong};letter-spacing:3px;color:${BRAND.ink};">${escapeHtml(couponCode)}</p>
        <p style="margin:6px 0 0;font-family:${BRAND.font};font-size:12px;color:${BRAND.muted};">Get ${discountPercent}% off · Valid for 72 hours · Single use</p>
      </div>`
    : "";

  const checkoutUrl = siteUrl("/checkout");

  const preheader = couponCode
    ? `${escapeHtml(name)}, you left something behind — come back and get ${discountPercent}% off!`
    : `${escapeHtml(name)}, you left something behind — your cart is waiting!`;

  const footerNote = couponCode
    ? `<span style="font-size:13px;color:${BRAND.muted};">Offer valid for 72 hours. Coupon can only be used once.</span>`
    : `<span style="font-size:13px;color:${BRAND.muted};">Your items are reserved for a limited time.</span>`;

  const html = layout({
    preheader,
    body: [
      heading(`Your cart is waiting, ${escapeHtml(name)} 🛍️`),
      paragraph(`You left some beautiful pieces in your Saffron Vastra cart. We've saved them for you — come back and complete your order.`),
      subheading("Items in your cart"),
      itemsTable,
      couponBlock,
      button("Complete Your Order", checkoutUrl),
      paragraph(footerNote),
    ].join(""),
  });

  const text = [
    `Hi ${name},`,
    "",
    "Your cart is waiting at Saffron Vastra!",
    "",
    "Items:",
    ...cart.items.map(
      (it: any) =>
        `- ${(it.variant as any).product.title} × ${it.quantity}: ${rupees(it.unitPriceSnapshotMinor)}`
    ),
    "",
    couponCode
      ? `Use coupon code ${couponCode} to get ${discountPercent}% off. Valid for 72 hours.`
      : "",
    "",
    `Complete your order: ${checkoutUrl}`,
  ]
    .filter((l) => l !== undefined)
    .join("\n");

  await sendEmail({
    to: cart.user.email,
    template: "cart-recovery",
    message: {
      subject: couponCode
        ? `Your cart is waiting — ${discountPercent}% off inside`
        : "Your cart is waiting — complete your order",
      html,
      text,
    },
    relatedId: cartId,
  });

  return { success: true, couponCode };
}
