import { prisma } from "../../database/prisma.js";
import { campaignPerformance, campaignState } from "../discounts/discounts.service.js";

/**
 * Sales dashboard: what the sales and their emails achieved in a period. Orders that were cancelled, failed or refunded
 * are left out of every revenue figure. Order item snapshots are used, so later price changes never alter history.
 */
export async function salesDashboard(days: number) {
  const period = [7, 30, 90, 365].includes(days) ? days : 30;
  const since = new Date(Date.now() - period * 86_400_000);
  const now = new Date();

  const [campaigns, onSaleNow, totals, saleTotals, daily, email, emailOrders] = await Promise.all([
    prisma.discountCampaign.findMany({
      where: { OR: [{ status: { in: ["Active", "Paused"] } }, { endsAt: { gte: since } }] },
      orderBy: { startsAt: "desc" },
      take: 50,
      include: { _count: { select: { products: true } } },
    }),
    prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT COUNT(DISTINCT dcp."productId") AS n
        FROM "discount_campaign_products" dcp
        JOIN "discount_campaigns" dc ON dc."id" = dcp."campaignId"
       WHERE dc."status" = 'Active' AND dc."startsAt" <= now() AND dc."endsAt" > now()`,
    prisma.$queryRaw<Array<{ orders: bigint; revenue: bigint }>>`
      SELECT COUNT(*) AS orders, COALESCE(SUM("totalMinor"), 0) AS revenue
        FROM "orders"
       WHERE "deletedAt" IS NULL AND "createdAt" >= ${since} AND "status" <> 'Cancelled' AND "paymentStatus" NOT IN ('Failed', 'Refunded')`,
    prisma.$queryRaw<Array<{ orders: bigint; units: bigint; revenue: bigint; savings: bigint }>>`
      SELECT COUNT(DISTINCT oi."orderId") AS orders, COALESCE(SUM(oi."quantity"), 0) AS units,
             COALESCE(SUM(oi."lineTotalMinor"), 0) AS revenue, COALESCE(SUM(oi."promotionDiscountMinor"), 0) AS savings
        FROM "order_items" oi JOIN "orders" o ON o."id" = oi."orderId"
       WHERE oi."discountCampaignId" IS NOT NULL AND o."deletedAt" IS NULL AND o."createdAt" >= ${since}
         AND o."status" <> 'Cancelled' AND o."paymentStatus" NOT IN ('Failed', 'Refunded')`,
    prisma.$queryRaw<Array<{ day: Date; revenue: bigint; orders: bigint }>>`
      SELECT date_trunc('day', o."createdAt" AT TIME ZONE 'Asia/Kolkata') AS day,
             COALESCE(SUM(oi."lineTotalMinor"), 0) AS revenue, COUNT(DISTINCT oi."orderId") AS orders
        FROM "order_items" oi JOIN "orders" o ON o."id" = oi."orderId"
       WHERE oi."discountCampaignId" IS NOT NULL AND o."deletedAt" IS NULL AND o."createdAt" >= ${since}
         AND o."status" <> 'Cancelled' AND o."paymentStatus" NOT IN ('Failed', 'Refunded')
       GROUP BY 1 ORDER BY 1`,
    prisma.$queryRaw<Array<{ sent: bigint; opened: bigint; clicked: bigint; unsubscribed: bigint; failed: bigint }>>`
      SELECT COUNT(*) FILTER (WHERE "status" = 'Sent') AS sent,
             COUNT(*) FILTER (WHERE "status" = 'Sent' AND "openedAt" IS NOT NULL) AS opened,
             COUNT(*) FILTER (WHERE "status" = 'Sent' AND "clickedAt" IS NOT NULL) AS clicked,
             COUNT(*) FILTER (WHERE "unsubscribedAt" IS NOT NULL) AS unsubscribed,
             COUNT(*) FILTER (WHERE "status" = 'Failed') AS failed
        FROM "email_campaign_recipients"
       WHERE "createdAt" >= ${since}`,
    prisma.$queryRaw<Array<{ orders: bigint; revenue: bigint }>>`
      SELECT COUNT(*) AS orders, COALESCE(SUM("totalMinor"), 0) AS revenue
        FROM "orders"
       WHERE "emailCampaignId" IS NOT NULL AND "deletedAt" IS NULL AND "createdAt" >= ${since}
         AND "status" <> 'Cancelled' AND "paymentStatus" NOT IN ('Failed', 'Refunded')`,
  ]);

  const perf = await campaignPerformance(campaigns.map((c) => c.id));
  const states = campaigns.map((c) => campaignState(c, now));
  const n = (v: bigint | number | undefined | null) => Number(v ?? 0);
  const e = email[0];
  const sent = n(e?.sent);
  const rate = (part: number) => (sent > 0 ? Math.round((part / sent) * 1000) / 10 : 0);
  const recentEmails = await prisma.emailCampaign.findMany({
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { id: true, name: true, status: true, sentCount: true, recipientCount: true, createdAt: true, discountCampaign: { select: { name: true } } },
  });

  return {
    periodDays: period,
    since,
    kpis: {
      liveSales: states.filter((s) => s === "Live").length,
      scheduledSales: states.filter((s) => s === "Scheduled").length,
      productsOnSale: n(onSaleNow[0]?.n),
      saleOrders: n(saleTotals[0]?.orders),
      saleUnits: n(saleTotals[0]?.units),
      saleRevenue: n(saleTotals[0]?.revenue) / 100,
      customerSavings: n(saleTotals[0]?.savings) / 100,
      totalOrders: n(totals[0]?.orders),
      totalRevenue: n(totals[0]?.revenue) / 100,
      emailsSent: sent,
      emailsFailed: n(e?.failed),
      openRate: rate(n(e?.opened)),
      clickRate: rate(n(e?.clicked)),
      unsubscribes: n(e?.unsubscribed),
      emailOrders: n(emailOrders[0]?.orders),
      emailRevenue: n(emailOrders[0]?.revenue) / 100,
    },
    daily: daily.map((d) => ({ day: d.day, revenue: n(d.revenue) / 100, orders: n(d.orders) })),
    campaigns: campaigns
      .map((c, i) => {
        const p = perf.get(c.id) || { orders: 0, units: 0, revenueMinor: 0, savingsMinor: 0 };
        return {
          id: c.id,
          name: c.name,
          state: states[i],
          discountType: c.discountType,
          value: c.discountType === "PERCENTAGE" ? c.discountValue : c.discountValue / 100,
          startsAt: c.startsAt,
          endsAt: c.endsAt,
          productCount: c._count.products,
          orders: p.orders,
          units: p.units,
          revenue: p.revenueMinor / 100,
          savings: p.savingsMinor / 100,
        };
      })
      .sort((a, b) => b.revenue - a.revenue || +new Date(b.startsAt) - +new Date(a.startsAt))
      .slice(0, 10),
    recentEmails,
  };
}

export type SalesDashboard = Awaited<ReturnType<typeof salesDashboard>>;
