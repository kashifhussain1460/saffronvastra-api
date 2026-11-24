import { Prisma } from "@prisma/client";
import { prisma } from "../../database/prisma.js";

/**
 * Who receives a sale email.
 *
 * Customers are identified from signed-in data only: favourites (wishlists) and active carts that contain at least one
 * product of the sale. Guests are never included (there is no address to write to and no consent). Each customer
 * appears once, with every matching sale product, and with the reason they were chosen (FAVOURITE, CART or BOTH).
 *
 * Left out, and counted so the admin can see why:
 *   - staff accounts, inactive accounts and unverified addresses;
 *   - customers without marketing consent, or whose address is suppressed (unsubscribed, bounced, blocked);
 *   - customers who already bought every matching product (orders that were not cancelled);
 *   - customers who were already queued an email for this sale by an earlier send.
 */

export type Segment = "FAVOURITE" | "CART" | "BOTH";

export interface AudienceBreakdown {
  matched: number;
  eligible: number;
  excluded: {
    staff: number;
    inactive: number;
    unverified: number;
    noConsent: number;
    suppressed: number;
    alreadyQueued: number;
  };
  bySource: { FAVOURITE: number; CART: number; BOTH: number };
}

/** The audience as a SQL fragment: one row per matched customer with the flags used to decide eligibility. */
function audienceSql(discountCampaignId: string, segment: Segment) {
  const includeFavourites = segment === "FAVOURITE" || segment === "BOTH";
  const includeCart = segment === "CART" || segment === "BOTH";
  return Prisma.sql`
    WITH sale_products AS (
      SELECT "productId" FROM "discount_campaign_products" WHERE "campaignId" = ${discountCampaignId}
    ),
    matches AS (
      SELECT DISTINCT w."userId" AS user_id, wi."productId" AS product_id, 'FAVOURITE' AS src
        FROM "wishlist_items" wi
        JOIN "wishlists" w ON w."id" = wi."wishlistId"
       WHERE ${includeFavourites} AND w."userId" IS NOT NULL
         AND wi."productId" IN (SELECT "productId" FROM sale_products)
      UNION
      SELECT DISTINCT c."userId", v."productId", 'CART'
        FROM "cart_items" ci
        JOIN "carts" c ON c."id" = ci."cartId"
        JOIN "product_variants" v ON v."id" = ci."variantId"
       WHERE ${includeCart} AND c."userId" IS NOT NULL AND c."status" = 'ACTIVE'
         AND v."productId" IN (SELECT "productId" FROM sale_products)
    ),
    purchased AS (
      SELECT DISTINCT o."userId" AS user_id, v."productId" AS product_id
        FROM "order_items" oi
        JOIN "orders" o ON o."id" = oi."orderId"
        JOIN "product_variants" v ON v."id" = oi."productVariantId"
       WHERE o."userId" IN (SELECT user_id FROM matches) AND o."status" <> 'Cancelled' AND o."deletedAt" IS NULL
    ),
    per_user AS (
      SELECT m.user_id,
             array_agg(DISTINCT m.product_id) AS product_ids,
             CASE WHEN bool_or(m.src = 'FAVOURITE') AND bool_or(m.src = 'CART') THEN 'BOTH'
                  WHEN bool_or(m.src = 'CART') THEN 'CART'
                  ELSE 'FAVOURITE' END AS source
        FROM matches m
       WHERE NOT EXISTS (SELECT 1 FROM purchased p WHERE p.user_id = m.user_id AND p.product_id = m.product_id)
       GROUP BY m.user_id
    ),
    flagged AS (
      SELECT pu.user_id,
             pu.product_ids,
             pu.source,
             lower(u."email") AS email,
             NULLIF(left(split_part(btrim(coalesce(cp."displayName", '')), ' ', 1), 40), '') AS first_name,
             EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r."id" = ur."roleId"
                      WHERE ur."userId" = u."id" AND r."code" IN ('ADMIN', 'ATELIER_STAFF')) AS is_staff,
             (u."status" = 'ACTIVE') AS is_active,
             (u."emailVerifiedAt" IS NOT NULL) AS is_verified,
             (coalesce(np."emailMarketing", false)
               OR EXISTS (SELECT 1 FROM "newsletter_subscribers" ns
                           WHERE lower(ns."email") = lower(u."email") AND ns."status" = 'Subscribed')) AS has_consent,
             EXISTS (SELECT 1 FROM "email_suppressions" s WHERE s."email" = lower(u."email")) AS is_suppressed,
             EXISTS (SELECT 1 FROM "email_campaign_recipients" r
                      WHERE r."discountCampaignId" = ${discountCampaignId} AND r."userId" = u."id") AS already_queued
        FROM per_user pu
        JOIN "users" u ON u."id" = pu.user_id
        LEFT JOIN "notification_preferences" np ON np."userId" = u."id"
        LEFT JOIN "customer_profiles" cp ON cp."userId" = u."id"
    )`;
}

const ELIGIBLE = Prisma.sql`NOT is_staff AND is_active AND is_verified AND has_consent AND NOT is_suppressed AND NOT already_queued`;

export async function previewAudience(discountCampaignId: string, segment: Segment): Promise<AudienceBreakdown> {
  const [row] = await prisma.$queryRaw<Array<Record<string, bigint>>>`
    ${audienceSql(discountCampaignId, segment)}
    SELECT COUNT(*) AS matched,
           COUNT(*) FILTER (WHERE ${ELIGIBLE}) AS eligible,
           COUNT(*) FILTER (WHERE is_staff) AS staff,
           COUNT(*) FILTER (WHERE NOT is_staff AND NOT is_active) AS inactive,
           COUNT(*) FILTER (WHERE NOT is_staff AND is_active AND NOT is_verified) AS unverified,
           COUNT(*) FILTER (WHERE NOT is_staff AND is_active AND is_verified AND NOT has_consent) AS no_consent,
           COUNT(*) FILTER (WHERE NOT is_staff AND is_active AND is_verified AND has_consent AND is_suppressed) AS suppressed,
           COUNT(*) FILTER (WHERE NOT is_staff AND is_active AND is_verified AND has_consent AND NOT is_suppressed AND already_queued) AS already_queued,
           COUNT(*) FILTER (WHERE ${ELIGIBLE} AND source = 'FAVOURITE') AS src_favourite,
           COUNT(*) FILTER (WHERE ${ELIGIBLE} AND source = 'CART') AS src_cart,
           COUNT(*) FILTER (WHERE ${ELIGIBLE} AND source = 'BOTH') AS src_both
      FROM flagged`;
  const n = (k: string) => Number(row?.[k] ?? 0);
  return {
    matched: n("matched"),
    eligible: n("eligible"),
    excluded: {
      staff: n("staff"),
      inactive: n("inactive"),
      unverified: n("unverified"),
      noConsent: n("no_consent"),
      suppressed: n("suppressed"),
      alreadyQueued: n("already_queued"),
    },
    bySource: { FAVOURITE: n("src_favourite"), CART: n("src_cart"), BOTH: n("src_both") },
  };
}

/**
 * Queues the eligible customers of a sale email: one row per customer, in one statement. Duplicates are impossible:
 * (emailCampaignId, userId) and (discountCampaignId, userId) are unique, and conflicting rows are skipped. The token
 * (two random UUIDs, 64 hex characters) is generated by PostgreSQL's cryptographically strong generator.
 * Returns how many customers were added.
 */
export async function queueAudience(emailCampaignId: string, discountCampaignId: string, segment: Segment, db: Prisma.TransactionClient | typeof prisma = prisma) {
  return db.$executeRaw`
    ${audienceSql(discountCampaignId, segment)}
    INSERT INTO "email_campaign_recipients"
      ("id", "emailCampaignId", "discountCampaignId", "userId", "email", "firstName", "source", "productIds",
       "status", "attempts", "nextAttemptAt", "token", "createdAt", "updatedAt")
    SELECT gen_random_uuid(), ${emailCampaignId}, ${discountCampaignId}, user_id, email, first_name, source, product_ids,
           'Pending', 0, now(), replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), now(), now()
      FROM flagged
     WHERE ${ELIGIBLE}
    ON CONFLICT DO NOTHING`;
}
