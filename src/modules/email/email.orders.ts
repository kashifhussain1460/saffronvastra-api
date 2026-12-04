import { prisma } from "../../database/prisma.js";
import { siteUrl } from "./email.layout.js";
import {
  OrderEmailData,
  TemplateName,
  adminNewOrderEmail,
  orderCancelledEmail,
  orderConfirmationEmail,
  orderDeliveredEmail,
  orderReadyEmail,
  orderShippedEmail,
  paymentReceivedEmail,
  shopAlertEmail,
} from "./email.templates.js";
import { rupees } from "./email.layout.js";
import { adminRecipients, queueEmail } from "./email.service.js";
import { paymentFailedEmail } from "./email.templates.extra.js";
import { background } from "../../common/background.js";
import { variantDetail } from "./email.variant.js";

const PAYMENT_LABELS: Record<string, string> = { COD: "Cash on Delivery", CASHFREE: "Online payment" };

async function loadOrder(orderId: string) {
  return prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      shipments: { orderBy: { createdAt: "desc" }, take: 1 },
      user: { select: { email: true, profile: { select: { displayName: true } } } },
    },
  });
}

type LoadedOrder = NonNullable<Awaited<ReturnType<typeof loadOrder>>>;

// The facts an order email needs, taken from the stored order.
function orderEmailData(order: LoadedOrder): { data: OrderEmailData; recipient: string | null } {
  const address = (order.shippingAddress || {}) as any;
  const provider = String((order.paymentMethod as any)?.provider || "").toUpperCase();
  const shipment = order.shipments[0];
  return {
    recipient: address.email || order.user?.email || null,
    data: {
      orderNumber: order.orderNumber,
      customerName: address.fullName || order.user?.profile?.displayName || "there",
      items: order.items.map((it) => ({
        title: it.productTitle,
        detail: variantDetail(it.size, it.colour),
        quantity: it.quantity,
        totalMinor: it.lineTotalMinor,
      })),
      subtotalMinor: order.subtotalMinor,
      shippingMinor: order.shippingMinor,
      discountMinor: order.discountMinor,
      taxMinor: order.taxMinor,
      totalMinor: order.totalMinor,
      shippingAddress: address,
      paymentMethodLabel: PAYMENT_LABELS[provider] || provider || "Not recorded",
      paymentProvider: provider,
      paymentStatus: order.paymentStatus,
      // Only a signed-in customer can open the order page.
      orderUrl: order.userId ? siteUrl(`/account/orders/${order.orderNumber}`) : null,
      createdAt: order.createdAt,
      carrier: shipment?.carrier,
      trackingNumber: shipment?.trackingNumber,
      trackingUrl: shipment?.trackingUrl,
      estimatedDelivery: shipment?.estimatedDelivery,
    },
  };
}

const CUSTOMER_TEMPLATES: Partial<Record<TemplateName, (d: OrderEmailData) => ReturnType<typeof orderConfirmationEmail>>> = {
  "order-confirmation": orderConfirmationEmail,
  "order-ready": orderReadyEmail,
  "order-shipped": orderShippedEmail,
  "order-delivered": orderDeliveredEmail,
  "order-cancelled": orderCancelledEmail,
  "payment-received": paymentReceivedEmail,
};

// What the shop alert calls each customer order email. The order confirmation is left out: the shop already gets
// the separate new-order email for it.
const SHOP_ALERT_LABELS: Partial<Record<TemplateName, string>> = {
  "order-ready": "Ready to ship",
  "order-shipped": "Shipped",
  "order-delivered": "Delivered",
  "order-cancelled": "Cancelled",
  "payment-received": "Payment received",
  "payment-failed": "Payment not confirmed",
};

function shopOrderRows(data: OrderEmailData, recipient: string | null): Array<[string, string]> {
  const address = (data.shippingAddress || {}) as any;
  const rows: Array<[string, string]> = [
    ["Order", data.orderNumber],
    ["Customer", data.customerName],
    ["Email", recipient || "not given"],
  ];
  if (address.phone) rows.push(["Phone", String(address.phone)]);
  rows.push(["Total", rupees(data.totalMinor)], ["Payment", `${data.paymentMethodLabel} (${data.paymentStatus})`]);
  return rows;
}

async function sendShopOrderAlert(order: LoadedOrder, label: string, summary: string, extra: Array<[string, string]> = []) {
  const { data, recipient } = orderEmailData(order);
  const message = shopAlertEmail({
    title: `Order ${order.orderNumber}: ${label}`,
    summary,
    rows: [...shopOrderRows(data, recipient), ...extra],
    adminUrl: siteUrl(`/admin/orders/${order.orderNumber}`),
  });
  for (const to of await adminRecipients()) {
    queueEmail({ to, template: "admin-order-update", message, relatedId: order.orderNumber });
  }
}

// Tell the shop about an order status change that sends the customer no email of its own (for example
// Processing, Shipped without tracking, Returned). Never throws and never delays the caller.
export function queueShopOrderStatusAlert(orderId: string, oldStatus: string, newStatus: string, statusNote?: string | null) {
  background((async () => {
    try {
      const order = await loadOrder(orderId);
      if (!order) return;
      await sendShopOrderAlert(
        order,
        newStatus,
        `The status of order ${order.orderNumber} changed from ${oldStatus} to ${newStatus}.`,
        statusNote ? [["Note", statusNote]] : []
      );
    } catch (error: any) {
      console.error(`[email] shop status alert for order ${orderId} failed:`, error?.message);
    }
  })());
}

// Email the customer about their order, and tell the shop. Never throws and never delays the caller.
export function queueOrderEmail(orderId: string, template: TemplateName) {
  background((async () => {
    try {
      const order = await loadOrder(orderId);
      if (!order) return;
      const label = SHOP_ALERT_LABELS[template];
      if (label) {
        const shipment = order.shipments[0];
        const extra: Array<[string, string]> = [];
        if (template === "order-shipped" && shipment) {
          if (shipment.carrier) extra.push(["Carrier", shipment.carrier]);
          if (shipment.trackingNumber) extra.push(["Tracking", shipment.trackingNumber]);
        }
        await sendShopOrderAlert(order, label, `Order ${order.orderNumber}: ${label.toLowerCase()}. The customer has been emailed.`, extra);
      }
      const { data, recipient } = orderEmailData(order);
      if (template === "payment-failed") {
        // the order page needs a signed-in customer; this page also works for guests (their browser holds the guest id)
        const retryUrl = siteUrl(`/order-confirmation?order=${encodeURIComponent(order.orderNumber)}`);
        queueEmail({ to: recipient, template, message: paymentFailedEmail({ customerName: data.customerName, orderNumber: data.orderNumber, totalMinor: data.totalMinor, retryUrl }), relatedId: order.orderNumber });
        return;
      }
      const render = CUSTOMER_TEMPLATES[template];
      if (!render) return;
      queueEmail({ to: recipient, template, message: render(data), relatedId: order.orderNumber });
    } catch (error: any) {
      console.error(`[email] ${template} for order ${orderId} failed:`, error?.message);
    }
  })());
}

// Tell the shop about a new order.
export function queueAdminNewOrderEmail(orderId: string) {
  background((async () => {
    try {
      const order = await loadOrder(orderId);
      if (!order) return;
      const { data, recipient } = orderEmailData(order);
      const message = adminNewOrderEmail({ ...data, customerEmail: recipient, adminUrl: siteUrl(`/admin/orders/${order.orderNumber}`) });
      for (const to of await adminRecipients()) {
        queueEmail({ to, template: "admin-new-order", message, relatedId: order.orderNumber });
      }
    } catch (error: any) {
      console.error(`[email] admin alert for order ${orderId} failed:`, error?.message);
    }
  })());
}
