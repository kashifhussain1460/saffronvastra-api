import { Prisma } from "@prisma/client";
import { prisma } from "../../database/prisma.js";
import { CampaignInput, toStoredDiscount } from "./discounts.schema.js";
import { discountPerUnit, invalidatePromotionCache, MIN_SALE_PRICE_MINOR } from "./pricing.js";

/**
 * Sales (discount campaigns): create, edit, switch on/off and report.
 *
 * Rules:
 * - A product can be in only one sale at a time: switching a sale on (or changing a running one) is refused when one of
 *   its products is in another switched-on sale whose dates overlap. Those checks run one at a time (advisory lock),
 *   so two admins cannot both pass them at once.
 * - Every write carries the version the admin loaded; an edit based on an older version is refused (409).
 * - Ended sales are kept for reporting and cannot be edited. Only drafts can be deleted.
 */

export type CampaignState = "Draft" | "Scheduled" | "Live" | "Paused" | "Expired" | "Ended";

const ACTIVATION_LOCK = 4729011; // pg_advisory_xact_lock key shared by every sale activation / change

export function httpError(statusCode: number, message: string, extra: Record<string, unknown> = {}) {
  const error: any = new Error(message);
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
}

export function campaignState(c: { status: string; startsAt: Date; endsAt: Date }, now = new Date()): CampaignState {
  if (c.status === "Draft") return "Draft";
  if (c.status === "Paused") return "Paused";
  if (c.status === "Ended") return "Ended";
  if (now.getTime() < c.startsAt.getTime()) return "Scheduled";
  if (now.getTime() >= c.endsAt.getTime()) return "Expired";
  return "Live";
}

export function serializeCampaign(c: any, now = new Date()) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    badgeText: c.badgeText,
    discountType: c.discountType,
    // percent, or rupees for a fixed amount (what the admin form edits)
    value: c.discountType === "PERCENTAGE" ? c.discountValue : c.discountValue / 100,
    maxDiscount: c.maxDiscountMinor != null ? c.maxDiscountMinor / 100 : null,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    status: c.status,
    state: campaignState(c, now),
    allowCouponStacking: c.allowCouponStacking,
    version: c.version,
    productCount: c._count?.products ?? c.products?.length ?? 0,
    activatedAt: c.activatedAt,
    endedAt: c.endedAt,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

const coverOf = (p: any) => p.images?.find((i: any) => i.isCover)?.url || p.images?.[0]?.url || null;

// ---------------------------------------------------------------------------------------------
// Validation against the catalogue
// ---------------------------------------------------------------------------------------------

async function loadProductsForCampaign(db: Prisma.TransactionClient | typeof prisma, productIds: string[]) {
  const products = await db.product.findMany({
    where: { id: { in: productIds } },
    select: {
      id: true,
      title: true,
      slug: true,
      status: true,
      deletedAt: true,
      basePriceMinor: true,
      variants: { where: { status: "Active" }, select: { priceOverrideMinor: true } },
    },
  });
  const found = new Map(products.map((p) => [p.id, p]));
  const missing = productIds.filter((id) => !found.get(id) || found.get(id)!.deletedAt);
  if (missing.length) {
    throw httpError(400, "Some selected products no longer exist. Refresh the list and choose again.", {
      errors: { productIds: [`${missing.length} product(s) not found`] },
    });
  }
  return products;
}

/** A fixed saving must leave every selected product (and variant price) at ₹1 or more. */
function assertFixedAmountFits(products: Awaited<ReturnType<typeof loadProductsForCampaign>>, stored: ReturnType<typeof toStoredDiscount>) {
  if (stored.discountType !== "FIXED_AMOUNT") return;
  let cheapest: { title: string; priceMinor: number } | null = null;
  for (const p of products) {
    for (const priceMinor of [p.basePriceMinor, ...p.variants.map((v) => v.priceOverrideMinor).filter((v): v is number => v != null)]) {
      if (!cheapest || priceMinor < cheapest.priceMinor) cheapest = { title: p.title, priceMinor };
    }
  }
  if (cheapest && stored.discountValue > cheapest.priceMinor - MIN_SALE_PRICE_MINOR) {
    throw httpError(400, `The fixed discount must be lower than the cheapest selected price (₹${(cheapest.priceMinor / 100).toLocaleString("en-IN")}, ${cheapest.title}).`, {
      errors: { value: ["Too large for the cheapest selected product"] },
    });
  }
}

/** Products of this sale that are also in another switched-on sale with overlapping dates. */
async function findOverlaps(
  db: Prisma.TransactionClient,
  args: { campaignId: string | null; productIds: string[]; startsAt: Date; endsAt: Date }
) {
  if (args.productIds.length === 0) return [];
  return db.discountCampaignProduct.findMany({
    where: {
      productId: { in: args.productIds },
      ...(args.campaignId ? { campaignId: { not: args.campaignId } } : {}),
      campaign: { status: { in: ["Active", "Paused"] }, startsAt: { lt: args.endsAt }, endsAt: { gt: args.startsAt } },
    },
    select: { product: { select: { title: true } }, campaign: { select: { id: true, name: true } } },
    take: 10,
  });
}

function overlapError(overlaps: Awaited<ReturnType<typeof findOverlaps>>) {
  const names = Array.from(new Set(overlaps.map((o) => o.campaign.name)));
  const titles = overlaps.slice(0, 3).map((o) => o.product.title);
  return httpError(
    409,
    `${titles.join(", ")}${overlaps.length > 3 ? " and others" : ""} ${overlaps.length === 1 ? "is" : "are"} already in the sale "${names[0]}" for some of these dates. A product can be in one sale at a time.`,
    { code: "SALE_OVERLAP", errors: { productIds: ["Already in another sale for these dates"] } }
  );
}

async function lockActivation(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACTIVATION_LOCK}::bigint)`;
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export async function listDiscountCampaigns(params: { state?: string; q?: string; page?: number; limit?: number }) {
  const page = Math.max(1, params.page || 1);
  const limit = Math.min(100, Math.max(1, params.limit || 20));
  const where: Prisma.DiscountCampaignWhereInput = {};
  if (params.q?.trim()) where.name = { contains: params.q.trim(), mode: "insensitive" };
  const now = new Date();
  // The live state depends on the dates, so it is translated into a date filter here.
  switch (params.state) {
    case "Draft":
    case "Paused":
    case "Ended":
      where.status = params.state;
      break;
    case "Scheduled":
      Object.assign(where, { status: "Active", startsAt: { gt: now } });
      break;
    case "Live":
      Object.assign(where, { status: "Active", startsAt: { lte: now }, endsAt: { gt: now } });
      break;
    case "Expired":
      Object.assign(where, { status: "Active", endsAt: { lte: now } });
      break;
  }
  const [total, rows] = await Promise.all([
    prisma.discountCampaign.count({ where }),
    prisma.discountCampaign.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: { _count: { select: { products: true } } },
    }),
  ]);
  return {
    items: rows.map((r) => serializeCampaign(r, now)),
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

export async function campaignPerformance(campaignIds: string[]) {
  if (campaignIds.length === 0) return new Map<string, { orders: number; units: number; revenueMinor: number; savingsMinor: number }>();
  const rows = await prisma.$queryRaw<Array<{ id: string; orders: bigint; units: bigint; revenue: bigint; savings: bigint }>>`
    SELECT oi."discountCampaignId" AS id,
           COUNT(DISTINCT oi."orderId") AS orders,
           COALESCE(SUM(oi."quantity"), 0) AS units,
           COALESCE(SUM(oi."lineTotalMinor"), 0) AS revenue,
           COALESCE(SUM(oi."promotionDiscountMinor"), 0) AS savings
      FROM "order_items" oi
      JOIN "orders" o ON o."id" = oi."orderId"
     WHERE oi."discountCampaignId" IN (${Prisma.join(campaignIds)})
       AND o."deletedAt" IS NULL
       AND o."status" <> 'Cancelled'
       AND o."paymentStatus" NOT IN ('Failed', 'Refunded')
     GROUP BY oi."discountCampaignId"`;
  return new Map(
    rows.map((r) => [r.id, { orders: Number(r.orders), units: Number(r.units), revenueMinor: Number(r.revenue), savingsMinor: Number(r.savings) }])
  );
}

export async function getDiscountCampaign(id: string) {
  const c = await prisma.discountCampaign.findUnique({
    where: { id },
    include: {
      products: {
        orderBy: { createdAt: "asc" },
        include: {
          product: {
            select: {
              id: true,
              title: true,
              slug: true,
              status: true,
              deletedAt: true,
              basePriceMinor: true,
              images: { orderBy: { sortOrder: "asc" }, take: 3, select: { url: true, isCover: true } },
            },
          },
        },
      },
      emailCampaigns: { orderBy: { createdAt: "desc" }, select: { id: true, name: true, status: true, sentCount: true, recipientCount: true, createdAt: true } },
    },
  });
  if (!c) throw httpError(404, "Sale not found");
  const performance = (await campaignPerformance([c.id])).get(c.id) || { orders: 0, units: 0, revenueMinor: 0, savingsMinor: 0 };
  return {
    ...serializeCampaign(c),
    products: c.products.map(({ product: p }) => {
      const saving = discountPerUnit(p.basePriceMinor, c);
      return {
        id: p.id,
        title: p.title,
        slug: p.slug,
        status: p.deletedAt ? "Deleted" : p.status,
        image: coverOf(p),
        price: p.basePriceMinor / 100,
        salePrice: (p.basePriceMinor - saving) / 100,
      };
    }),
    emailCampaigns: c.emailCampaigns,
    performance: {
      orders: performance.orders,
      units: performance.units,
      revenue: performance.revenueMinor / 100,
      savings: performance.savingsMinor / 100,
    },
  };
}

/** Sale prices for a set of products under a proposed discount, before anything is saved. */
export async function previewDiscount(input: Pick<CampaignInput, "discountType" | "value" | "maxDiscount" | "productIds" | "startsAt" | "endsAt">, campaignId: string | null) {
  const stored = toStoredDiscount(input);
  const products = await prisma.product.findMany({
    where: { id: { in: input.productIds }, deletedAt: null },
    select: { id: true, title: true, basePriceMinor: true, status: true },
  });
  const overlaps = await prisma.$transaction((tx) => findOverlaps(tx, { campaignId, productIds: input.productIds, startsAt: input.startsAt, endsAt: input.endsAt }));
  return {
    products: products.map((p) => {
      const saving = discountPerUnit(p.basePriceMinor, stored);
      return { id: p.id, title: p.title, status: p.status, price: p.basePriceMinor / 100, salePrice: (p.basePriceMinor - saving) / 100, saving: saving / 100 };
    }),
    overlaps: overlaps.map((o) => ({ product: o.product.title, campaign: o.campaign.name, campaignId: o.campaign.id })),
  };
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

export async function createDiscountCampaign(input: CampaignInput, actorUserId: string | null) {
  const stored = toStoredDiscount(input);
  const products = await loadProductsForCampaign(prisma, input.productIds);
  assertFixedAmountFits(products, stored);
  const created = await prisma.discountCampaign.create({
    data: {
      name: input.name,
      description: input.description,
      badgeText: input.badgeText,
      ...stored,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      allowCouponStacking: input.allowCouponStacking,
      status: "Draft",
      createdByUserId: actorUserId,
      updatedByUserId: actorUserId,
      products: { create: input.productIds.map((productId) => ({ productId })) },
    },
    include: { _count: { select: { products: true } } },
  });
  return serializeCampaign(created);
}

export async function updateDiscountCampaign(id: string, input: CampaignInput & { version: number }, actorUserId: string | null) {
  const stored = toStoredDiscount(input);
  const result = await prisma.$transaction(
    async (tx) => {
      await lockActivation(tx);
      const existing = await tx.discountCampaign.findUnique({ where: { id } });
      if (!existing) throw httpError(404, "Sale not found");
      if (existing.version !== input.version) {
        throw httpError(409, "This sale was changed by someone else. Reload it to see the latest version.", { code: "STALE_VERSION" });
      }
      if (existing.status === "Ended") throw httpError(409, "An ended sale cannot be changed. Create a new sale instead.");
      const products = await loadProductsForCampaign(tx, input.productIds);
      assertFixedAmountFits(products, stored);
      if (existing.status === "Active" || existing.status === "Paused") {
        if (existing.status === "Active" && input.endsAt.getTime() <= Date.now()) {
          throw httpError(400, "A running sale must end in the future. Use End sale to stop it now.", { errors: { endsAt: ["Must be in the future"] } });
        }
        const overlaps = await findOverlaps(tx, { campaignId: id, productIds: input.productIds, startsAt: input.startsAt, endsAt: input.endsAt });
        if (overlaps.length) throw overlapError(overlaps);
      }
      const claimed = await tx.discountCampaign.updateMany({
        where: { id, version: input.version },
        data: {
          name: input.name,
          description: input.description,
          badgeText: input.badgeText,
          ...stored,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          allowCouponStacking: input.allowCouponStacking,
          updatedByUserId: actorUserId,
          version: { increment: 1 },
        },
      });
      if (claimed.count === 0) throw httpError(409, "This sale was changed by someone else. Reload it to see the latest version.", { code: "STALE_VERSION" });
      await tx.discountCampaignProduct.deleteMany({ where: { campaignId: id, productId: { notIn: input.productIds } } });
      await tx.discountCampaignProduct.createMany({ data: input.productIds.map((productId) => ({ campaignId: id, productId })), skipDuplicates: true });
      return tx.discountCampaign.findUniqueOrThrow({ where: { id }, include: { _count: { select: { products: true } } } });
    },
    { maxWait: 10_000, timeout: 20_000 }
  );
  invalidatePromotionCache();
  return serializeCampaign(result);
}

export async function changeDiscountCampaignStatus(id: string, action: "activate" | "pause" | "end", version: number, actorUserId: string | null) {
  const result = await prisma.$transaction(
    async (tx) => {
      await lockActivation(tx);
      const existing = await tx.discountCampaign.findUnique({ where: { id }, include: { products: { select: { productId: true } } } });
      if (!existing) throw httpError(404, "Sale not found");
      if (existing.version !== version) {
        throw httpError(409, "This sale was changed by someone else. Reload it to see the latest version.", { code: "STALE_VERSION" });
      }
      const now = new Date();
      let data: Prisma.DiscountCampaignUpdateManyMutationInput;
      if (action === "activate") {
        if (existing.status !== "Draft" && existing.status !== "Paused") throw httpError(409, `A ${existing.status.toLowerCase()} sale cannot be switched on.`);
        if (existing.endsAt.getTime() <= now.getTime()) throw httpError(400, "The end date has passed. Move it into the future first.", { errors: { endsAt: ["Must be in the future"] } });
        if (existing.products.length === 0) throw httpError(400, "Add at least one product first.");
        const overlaps = await findOverlaps(tx, {
          campaignId: id,
          productIds: existing.products.map((p) => p.productId),
          startsAt: existing.startsAt,
          endsAt: existing.endsAt,
        });
        if (overlaps.length) throw overlapError(overlaps);
        data = { status: "Active", activatedAt: existing.activatedAt ?? now };
      } else if (action === "pause") {
        if (existing.status !== "Active") throw httpError(409, "Only a switched-on sale can be paused.");
        data = { status: "Paused" };
      } else {
        if (existing.status !== "Active" && existing.status !== "Paused") throw httpError(409, "Only a switched-on or paused sale can be ended.");
        data = { status: "Ended", endedAt: now };
      }
      const claimed = await tx.discountCampaign.updateMany({
        where: { id, version },
        data: { ...data, updatedByUserId: actorUserId, version: { increment: 1 } },
      });
      if (claimed.count === 0) throw httpError(409, "This sale was changed by someone else. Reload it to see the latest version.", { code: "STALE_VERSION" });
      // A sale that stops also stops its queued emails: they would advertise prices that no longer exist.
      if (action !== "activate") {
        await tx.emailCampaignRecipient.updateMany({
          where: { discountCampaignId: id, status: "Pending" },
          data: { status: "Skipped", skipReason: action === "pause" ? "Sale paused" : "Sale ended" },
        });
      }
      return tx.discountCampaign.findUniqueOrThrow({ where: { id }, include: { _count: { select: { products: true } } } });
    },
    { maxWait: 10_000, timeout: 20_000 }
  );
  invalidatePromotionCache();
  return serializeCampaign(result);
}

export async function deleteDiscountCampaign(id: string) {
  const existing = await prisma.discountCampaign.findUnique({ where: { id } });
  if (!existing) throw httpError(404, "Sale not found");
  if (existing.status !== "Draft") throw httpError(409, "Only a draft sale can be deleted. End it instead; ended sales stay in the reports.");
  await prisma.discountCampaign.delete({ where: { id } });
  invalidatePromotionCache();
  return { id };
}
