import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../database/prisma.js";
import { sendEmail } from "../email/email.service.js";
import { applyPromotion } from "../discounts/pricing.js";
import { httpError } from "../discounts/discounts.service.js";
import { previewAudience, queueAudience, type Segment } from "./audience.js";
import { MAX_EMAIL_PRODUCTS, saleCampaignEmail } from "./campaignEmail.js";
import { kickEmailWorker, refreshCampaignCounters, STOPPED_MID_SEND } from "./emailWorker.js";

/**
 * Sale emails: one EmailCampaign per send. Draft -> (Scheduled ->) Sending -> Completed, or Cancelled.
 * Sending only queues recipient rows (one SQL statement); the background worker delivers them.
 */

const text = (label: string, min: number, max: number) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} is required` })
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be ${max} characters or fewer`);
const optionalText = (label: string, max: number) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : v))
    .refine((v) => v == null || v.length <= max, `${label} must be ${max} characters or fewer`)
    .transform((v) => (v ? v : null));
const optionalDate = (label: string) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((v, ctx) => {
      if (v == null || v === "") return null;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} is not a valid date` });
        return z.NEVER;
      }
      return d;
    });

export const SEGMENTS = ["FAVOURITE", "CART", "BOTH"] as const;
export const segmentSchema = z.enum(SEGMENTS, { errorMap: () => ({ message: "Choose who should receive it" }) });

export const emailCampaignSchema = z.object({
  discountCampaignId: z.string({ required_error: "Choose a sale" }).uuid("Choose a sale"),
  name: text("Name", 3, 120),
  subject: text("Subject", 3, 150),
  preheader: optionalText("Preview text", 150),
  headline: optionalText("Headline", 120),
  intro: optionalText("Message", 2000),
  segment: segmentSchema,
});
export const sendSchema = z.object({ scheduledAt: optionalDate("Send time") });

export type EmailCampaignInput = z.infer<typeof emailCampaignSchema>;

export function serializeEmailCampaign(c: any) {
  return {
    id: c.id,
    discountCampaignId: c.discountCampaignId,
    discountCampaign: c.discountCampaign
      ? { id: c.discountCampaign.id, name: c.discountCampaign.name, status: c.discountCampaign.status, startsAt: c.discountCampaign.startsAt, endsAt: c.discountCampaign.endsAt }
      : null,
    name: c.name,
    subject: c.subject,
    preheader: c.preheader,
    headline: c.headline,
    intro: c.intro,
    segment: c.segment,
    status: c.status,
    scheduledAt: c.scheduledAt,
    startedAt: c.startedAt,
    completedAt: c.completedAt,
    cancelledAt: c.cancelledAt,
    recipientCount: c.recipientCount,
    sentCount: c.sentCount,
    failedCount: c.failedCount,
    skippedCount: c.skippedCount,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

const withSale = { discountCampaign: { select: { id: true, name: true, status: true, startsAt: true, endsAt: true } } } as const;

async function loadSale(id: string) {
  const sale = await prisma.discountCampaign.findUnique({ where: { id } });
  if (!sale) throw httpError(400, "Choose a sale", { errors: { discountCampaignId: ["Sale not found"] } });
  return sale;
}

function assertSaleRunning(sale: { status: string; startsAt: Date; endsAt: Date }, at = new Date()) {
  if (sale.status !== "Active") throw httpError(409, "Switch the sale on before emailing customers about it.");
  if (sale.endsAt <= at) throw httpError(409, "The sale has ended.");
  if (sale.startsAt > at) throw httpError(409, "The sale has not started yet. Schedule the email for when it starts.");
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export async function listEmailCampaigns(params: { status?: string; page?: number; limit?: number }) {
  const page = Math.max(1, params.page || 1);
  const limit = Math.min(100, Math.max(1, params.limit || 20));
  const where: Prisma.EmailCampaignWhereInput = params.status ? { status: params.status } : {};
  const [total, rows] = await Promise.all([
    prisma.emailCampaign.count({ where }),
    prisma.emailCampaign.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit, include: withSale }),
  ]);
  const stats = await engagementFor(rows.map((r) => r.id));
  return {
    items: rows.map((r) => ({ ...serializeEmailCampaign(r), ...(stats.get(r.id) || emptyEngagement()) })),
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

const emptyEngagement = () => ({ opened: 0, clicked: 0, unsubscribed: 0, orders: 0, revenue: 0 });

async function engagementFor(ids: string[]) {
  const map = new Map<string, ReturnType<typeof emptyEngagement>>();
  if (ids.length === 0) return map;
  const [recipientRows, orderRows] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; opened: bigint; clicked: bigint; unsubscribed: bigint }>>`
      SELECT "emailCampaignId" AS id,
             COUNT(*) FILTER (WHERE "openedAt" IS NOT NULL) AS opened,
             COUNT(*) FILTER (WHERE "clickedAt" IS NOT NULL) AS clicked,
             COUNT(*) FILTER (WHERE "unsubscribedAt" IS NOT NULL) AS unsubscribed
        FROM "email_campaign_recipients" WHERE "emailCampaignId" IN (${Prisma.join(ids)})
       GROUP BY "emailCampaignId"`,
    prisma.$queryRaw<Array<{ id: string; orders: bigint; revenue: bigint }>>`
      SELECT "emailCampaignId" AS id, COUNT(*) AS orders, COALESCE(SUM("totalMinor"), 0) AS revenue
        FROM "orders"
       WHERE "emailCampaignId" IN (${Prisma.join(ids)}) AND "deletedAt" IS NULL AND "status" <> 'Cancelled' AND "paymentStatus" NOT IN ('Failed', 'Refunded')
       GROUP BY "emailCampaignId"`,
  ]);
  for (const id of ids) map.set(id, emptyEngagement());
  for (const r of recipientRows) Object.assign(map.get(r.id)!, { opened: Number(r.opened), clicked: Number(r.clicked), unsubscribed: Number(r.unsubscribed) });
  for (const r of orderRows) Object.assign(map.get(r.id)!, { orders: Number(r.orders), revenue: Number(r.revenue) / 100 });
  return map;
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

export async function getEmailCampaign(id: string) {
  const c = await prisma.emailCampaign.findUnique({ where: { id }, include: withSale });
  if (!c) throw httpError(404, "Email campaign not found");
  const [engagement, byStatus, bySource, recentEvents, pendingDue] = await Promise.all([
    engagementFor([id]).then((m) => m.get(id)!),
    prisma.emailCampaignRecipient.groupBy({ by: ["status"], where: { emailCampaignId: id }, _count: { _all: true } }),
    prisma.emailCampaignRecipient.groupBy({ by: ["source"], where: { emailCampaignId: id }, _count: { _all: true } }),
    prisma.emailCampaignEvent.findMany({ where: { emailCampaignId: id }, orderBy: { createdAt: "desc" }, take: 25, select: { id: true, type: true, detail: true, createdAt: true } }),
    prisma.emailCampaignRecipient.count({ where: { emailCampaignId: id, status: "Pending", nextAttemptAt: { lte: new Date() } } }),
  ]);
  // an admin looking at a send with due work nudges the worker (the cron is only a daily safety net)
  if (c.status === "Sending" && pendingDue > 0) kickEmailWorker();
  const statusCounts = Object.fromEntries(byStatus.map((g) => [g.status, g._count._all]));
  const sent = statusCounts.Sent || 0;
  return {
    ...serializeEmailCampaign(c),
    statusCounts,
    sourceCounts: Object.fromEntries(bySource.map((g) => [g.source, g._count._all])),
    engagement: {
      ...engagement,
      openRate: pct(engagement.opened, sent),
      clickRate: pct(engagement.clicked, sent),
      unsubscribeRate: pct(engagement.unsubscribed, sent),
      conversionRate: pct(engagement.orders, sent),
    },
    // Event details never carry addresses; the event types are enough for the timeline.
    recentEvents: recentEvents.map((e) => ({ id: e.id, type: e.type, createdAt: e.createdAt, detail: e.detail })),
  };
}

export async function listRecipients(id: string, params: { status?: string; q?: string; page?: number; limit?: number }) {
  const page = Math.max(1, params.page || 1);
  const limit = Math.min(100, Math.max(1, params.limit || 25));
  const where: Prisma.EmailCampaignRecipientWhereInput = {
    emailCampaignId: id,
    ...(params.status ? { status: params.status } : {}),
    ...(params.q?.trim() ? { email: { contains: params.q.trim().toLowerCase() } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.emailCampaignRecipient.count({ where }),
    prisma.emailCampaignRecipient.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        email: true,
        firstName: true,
        source: true,
        productIds: true,
        status: true,
        attempts: true,
        lastError: true,
        skipReason: true,
        nextAttemptAt: true,
        sentAt: true,
        openedAt: true,
        clickedAt: true,
        unsubscribedAt: true,
        convertedAt: true,
        convertedOrderId: true,
      },
    }),
  ]);
  return {
    items: rows.map(({ productIds, ...r }) => ({ ...r, productCount: productIds.length })),
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

export async function audiencePreview(discountCampaignId: string, segment: Segment) {
  await loadSale(discountCampaignId);
  return previewAudience(discountCampaignId, segment);
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

export async function createEmailCampaign(input: EmailCampaignInput, actorUserId: string | null) {
  const sale = await loadSale(input.discountCampaignId);
  if (sale.status === "Ended") throw httpError(409, "This sale has ended. Choose a running or upcoming sale.");
  const created = await prisma.emailCampaign.create({
    data: { ...input, status: "Draft", createdByUserId: actorUserId },
    include: withSale,
  });
  return serializeEmailCampaign(created);
}

export async function updateEmailCampaign(id: string, input: EmailCampaignInput) {
  const existing = await prisma.emailCampaign.findUnique({ where: { id } });
  if (!existing) throw httpError(404, "Email campaign not found");
  if (existing.status !== "Draft" && existing.status !== "Scheduled") throw httpError(409, "Only a draft or scheduled email can be changed.");
  const sale = await loadSale(input.discountCampaignId);
  if (sale.status === "Ended") throw httpError(409, "This sale has ended. Choose a running or upcoming sale.");
  const claimed = await prisma.emailCampaign.updateMany({ where: { id, status: { in: ["Draft", "Scheduled"] } }, data: input });
  if (claimed.count === 0) throw httpError(409, "This email has just started sending and can no longer be changed.");
  return serializeEmailCampaign(await prisma.emailCampaign.findUniqueOrThrow({ where: { id }, include: withSale }));
}

export async function deleteEmailCampaign(id: string) {
  const deleted = await prisma.emailCampaign.deleteMany({ where: { id, status: "Draft" } });
  if (deleted.count === 0) {
    const exists = await prisma.emailCampaign.findUnique({ where: { id }, select: { id: true } });
    throw exists ? httpError(409, "Only a draft email can be deleted. Cancel it instead.") : httpError(404, "Email campaign not found");
  }
  return { id };
}

/** Sends the real email, filled with this sale's products at today's prices, to the signed-in admin only. */
export async function sendTestEmail(id: string, adminEmail: string) {
  const c = await prisma.emailCampaign.findUnique({ where: { id }, include: { discountCampaign: true } });
  if (!c) throw httpError(404, "Email campaign not found");
  if (!c.discountCampaign) throw httpError(409, "This email is not linked to a sale.");
  const saleProducts = await prisma.discountCampaignProduct.findMany({
    where: { campaignId: c.discountCampaign.id, product: { deletedAt: null } },
    take: MAX_EMAIL_PRODUCTS,
    select: { product: { select: { id: true, title: true, slug: true, basePriceMinor: true, images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true } } } } },
  });
  if (saleProducts.length === 0) throw httpError(409, "The sale has no products.");
  // Priced as if the sale were live now, so a test can be checked before the sale starts.
  const rule = {
    campaignId: c.discountCampaign.id,
    name: c.discountCampaign.name,
    badgeText: c.discountCampaign.badgeText,
    discountType: c.discountCampaign.discountType as "PERCENTAGE" | "FIXED_AMOUNT",
    discountValue: c.discountCampaign.discountValue,
    maxDiscountMinor: c.discountCampaign.maxDiscountMinor,
    startsAt: new Date(0),
    endsAt: new Date(Date.now() + 86_400_000),
    allowCouponStacking: c.discountCampaign.allowCouponStacking,
  };
  const products = saleProducts.map(({ product: p }) => {
    const priced = applyPromotion(p, new Map([[p.id, [rule]]])) as any;
    return { title: p.title, slug: p.slug, image: p.images[0]?.url ?? null, priceMinor: p.basePriceMinor, salePriceMinor: priced.basePriceMinor };
  });
  const message = saleCampaignEmail({
    subject: `[Test] ${c.subject}`,
    preheader: c.preheader,
    headline: c.headline,
    intro: c.intro,
    firstName: null,
    saleName: c.discountCampaign.name,
    endsAt: c.discountCampaign.endsAt,
    source: c.segment === "CART" ? "CART" : c.segment === "BOTH" ? "BOTH" : "FAVOURITE",
    products,
    token: "0".repeat(64), // not a real recipient: tracking and unsubscribe do nothing for it
  });
  const result = await sendEmail({ to: adminEmail, template: "sale-campaign", message, relatedId: `test:${c.id}` });
  return { to: adminEmail, status: result?.status ?? "Failed", error: result?.error ?? null };
}

/**
 * "Send": now, or at `scheduledAt`. A scheduled send picks its audience when it starts, so the latest favourites,
 * carts and consent are used.
 */
export async function queueEmailCampaign(id: string, scheduledAt: Date | null) {
  const c = await prisma.emailCampaign.findUnique({ where: { id }, include: { discountCampaign: true } });
  if (!c) throw httpError(404, "Email campaign not found");
  if (c.status !== "Draft" && c.status !== "Scheduled") throw httpError(409, `This email is already ${c.status.toLowerCase()}.`);
  if (!c.discountCampaign) throw httpError(409, "This email is not linked to a sale.");
  const sale = c.discountCampaign;

  if (scheduledAt && scheduledAt.getTime() > Date.now() + 60_000) {
    if (sale.status !== "Active") throw httpError(409, "Switch the sale on before scheduling its email.");
    if (scheduledAt < sale.startsAt || scheduledAt >= sale.endsAt) {
      throw httpError(400, "Schedule the email while the sale is running.", { errors: { scheduledAt: ["Must be between the sale start and end"] } });
    }
    const claimed = await prisma.emailCampaign.updateMany({ where: { id, status: { in: ["Draft", "Scheduled"] } }, data: { status: "Scheduled", scheduledAt } });
    if (claimed.count === 0) throw httpError(409, "This email has just started sending.");
    return serializeEmailCampaign(await prisma.emailCampaign.findUniqueOrThrow({ where: { id }, include: withSale }));
  }
  return startSending(id, { kick: true });
}

/** Draft/Scheduled -> Sending: queues the audience in one transaction and starts the worker. */
export async function startSending(id: string, opts: { kick: boolean }) {
  const result = await prisma.$transaction(
    async (tx) => {
      const c = await tx.emailCampaign.findUnique({ where: { id }, include: { discountCampaign: true } });
      if (!c) throw httpError(404, "Email campaign not found");
      if (c.status !== "Draft" && c.status !== "Scheduled") throw httpError(409, `This email is already ${c.status.toLowerCase()}.`);
      if (!c.discountCampaign) throw httpError(409, "This email is not linked to a sale.");
      try {
        assertSaleRunning(c.discountCampaign);
      } catch (error) {
        // a scheduled send whose sale stopped is cancelled rather than retried forever
        if (c.status === "Scheduled") {
          await tx.emailCampaign.update({ where: { id }, data: { status: "Cancelled", cancelledAt: new Date() } });
          await tx.emailCampaignEvent.create({ data: { emailCampaignId: id, type: "Cancelled", detail: { reason: "Sale not running at send time" } } });
          return null;
        }
        throw error;
      }
      const claimed = await tx.emailCampaign.updateMany({
        where: { id, status: { in: ["Draft", "Scheduled"] } },
        data: { status: "Sending", startedAt: new Date() },
      });
      if (claimed.count === 0) throw httpError(409, "This email is already sending.");
      const queued = await queueAudience(id, c.discountCampaign.id, c.segment as Segment, tx);
      await tx.emailCampaignEvent.create({ data: { emailCampaignId: id, type: "Queued", detail: { recipients: queued } } });
      await tx.emailCampaign.update({
        where: { id },
        data: queued === 0 ? { recipientCount: 0, status: "Completed", completedAt: new Date() } : { recipientCount: queued },
      });
      return queued;
    },
    { maxWait: 10_000, timeout: 60_000 }
  );
  if (result && opts.kick) kickEmailWorker();
  return serializeEmailCampaign(await prisma.emailCampaign.findUniqueOrThrow({ where: { id }, include: withSale }));
}

export async function cancelEmailCampaign(id: string) {
  const c = await prisma.emailCampaign.findUnique({ where: { id } });
  if (!c) throw httpError(404, "Email campaign not found");
  if (!["Draft", "Scheduled", "Sending"].includes(c.status)) throw httpError(409, `A ${c.status.toLowerCase()} email cannot be cancelled.`);
  await prisma.$transaction([
    prisma.emailCampaign.updateMany({ where: { id, status: { in: ["Draft", "Scheduled", "Sending"] } }, data: { status: "Cancelled", cancelledAt: new Date() } }),
    // messages already handed to the mail server cannot be recalled; everything still waiting is stopped
    prisma.emailCampaignRecipient.updateMany({ where: { emailCampaignId: id, status: "Pending" }, data: { status: "Cancelled", skipReason: "Send cancelled" } }),
    prisma.emailCampaignEvent.create({ data: { emailCampaignId: id, type: "Cancelled" } }),
  ]);
  await refreshCampaignCounters(id);
  return serializeEmailCampaign(await prisma.emailCampaign.findUniqueOrThrow({ where: { id }, include: withSale }));
}

export async function retryFailedRecipients(id: string) {
  const c = await prisma.emailCampaign.findUnique({ where: { id }, include: { discountCampaign: true } });
  if (!c) throw httpError(404, "Email campaign not found");
  if (c.status !== "Sending" && c.status !== "Completed") throw httpError(409, "Only a sent email can retry its failed recipients.");
  if (!c.discountCampaign) throw httpError(409, "This email is not linked to a sale.");
  assertSaleRunning(c.discountCampaign);
  const reset = await prisma.$transaction(async (tx) => {
    // only failures that provably did not reach the mail server (no stored Sent message) are retried
    const updated = await tx.emailCampaignRecipient.updateMany({
      where: { emailCampaignId: id, status: "Failed", OR: [{ lastError: null }, { NOT: { lastError: { startsWith: STOPPED_MID_SEND } } }] },
      data: { status: "Pending", attempts: 0, nextAttemptAt: new Date(), lastError: null },
    });
    if (updated.count > 0) {
      await tx.emailCampaign.update({ where: { id }, data: { status: "Sending", completedAt: null } });
      await tx.emailCampaignEvent.create({ data: { emailCampaignId: id, type: "Retried", detail: { recipients: updated.count } } });
    }
    return updated.count;
  });
  if (reset > 0) kickEmailWorker();
  return { retried: reset };
}
