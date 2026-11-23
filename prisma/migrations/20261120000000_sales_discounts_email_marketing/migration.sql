-- Sales & discount campaigns + automated email marketing.
-- Additive only: new tables, new nullable / defaulted columns on orders and order_items. Existing rows and prices are untouched.

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "emailCampaignId" TEXT,
ADD COLUMN     "emailRecipientId" TEXT,
ADD COLUMN     "promotionDiscountMinor" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "discountCampaignId" TEXT,
ADD COLUMN     "discountCampaignName" TEXT,
ADD COLUMN     "originalUnitPriceMinor" INTEGER,
ADD COLUMN     "promotionDiscountMinor" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "discount_campaigns" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "badgeText" TEXT,
    "discountType" TEXT NOT NULL,
    "discountValue" INTEGER NOT NULL,
    "maxDiscountMinor" INTEGER,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Draft',
    "allowCouponStacking" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "activatedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discount_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discount_campaign_products" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discount_campaign_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_campaigns" (
    "id" TEXT NOT NULL,
    "discountCampaignId" TEXT,
    "name" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "preheader" TEXT,
    "headline" TEXT,
    "intro" TEXT,
    "segment" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Draft',
    "scheduledAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_campaign_recipients" (
    "id" TEXT NOT NULL,
    "emailCampaignId" TEXT NOT NULL,
    "discountCampaignId" TEXT,
    "userId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "firstName" TEXT,
    "source" TEXT NOT NULL,
    "productIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "skipReason" TEXT,
    "token" TEXT NOT NULL,
    "emailMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "clickedAt" TIMESTAMP(3),
    "unsubscribedAt" TIMESTAMP(3),
    "convertedAt" TIMESTAMP(3),
    "convertedOrderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_campaign_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_campaign_events" (
    "id" TEXT NOT NULL,
    "emailCampaignId" TEXT NOT NULL,
    "recipientId" TEXT,
    "type" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_campaign_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_suppressions" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "source" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "discount_campaigns_status_startsAt_endsAt_idx" ON "discount_campaigns"("status", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "discount_campaign_products_productId_idx" ON "discount_campaign_products"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "discount_campaign_products_campaignId_productId_key" ON "discount_campaign_products"("campaignId", "productId");

-- CreateIndex
CREATE INDEX "email_campaigns_status_scheduledAt_idx" ON "email_campaigns"("status", "scheduledAt");

-- CreateIndex
CREATE INDEX "email_campaigns_discountCampaignId_idx" ON "email_campaigns"("discountCampaignId");

-- CreateIndex
CREATE UNIQUE INDEX "email_campaign_recipients_token_key" ON "email_campaign_recipients"("token");

-- CreateIndex
CREATE INDEX "email_campaign_recipients_status_nextAttemptAt_idx" ON "email_campaign_recipients"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "email_campaign_recipients_emailCampaignId_status_idx" ON "email_campaign_recipients"("emailCampaignId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "email_campaign_recipients_emailCampaignId_userId_key" ON "email_campaign_recipients"("emailCampaignId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "email_campaign_recipients_discountCampaignId_userId_key" ON "email_campaign_recipients"("discountCampaignId", "userId");

-- CreateIndex
CREATE INDEX "email_campaign_events_emailCampaignId_type_createdAt_idx" ON "email_campaign_events"("emailCampaignId", "type", "createdAt");

-- CreateIndex
CREATE INDEX "email_campaign_events_recipientId_idx" ON "email_campaign_events"("recipientId");

-- CreateIndex
CREATE UNIQUE INDEX "email_suppressions_email_key" ON "email_suppressions"("email");

-- CreateIndex
CREATE INDEX "orders_emailCampaignId_idx" ON "orders"("emailCampaignId");

-- CreateIndex
CREATE INDEX "order_items_discountCampaignId_idx" ON "order_items"("discountCampaignId");

-- AddForeignKey
ALTER TABLE "discount_campaign_products" ADD CONSTRAINT "discount_campaign_products_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "discount_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discount_campaign_products" ADD CONSTRAINT "discount_campaign_products_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaigns" ADD CONSTRAINT "email_campaigns_discountCampaignId_fkey" FOREIGN KEY ("discountCampaignId") REFERENCES "discount_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_recipients" ADD CONSTRAINT "email_campaign_recipients_emailCampaignId_fkey" FOREIGN KEY ("emailCampaignId") REFERENCES "email_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_recipients" ADD CONSTRAINT "email_campaign_recipients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_events" ADD CONSTRAINT "email_campaign_events_emailCampaignId_fkey" FOREIGN KEY ("emailCampaignId") REFERENCES "email_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_events" ADD CONSTRAINT "email_campaign_events_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "email_campaign_recipients"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Database-level guards (the API validates the same rules first).
ALTER TABLE "discount_campaigns" ADD CONSTRAINT "discount_campaigns_type_check" CHECK ("discountType" IN ('PERCENTAGE', 'FIXED_AMOUNT'));
ALTER TABLE "discount_campaigns" ADD CONSTRAINT "discount_campaigns_value_check" CHECK ("discountValue" > 0 AND ("discountType" <> 'PERCENTAGE' OR "discountValue" <= 90));
ALTER TABLE "discount_campaigns" ADD CONSTRAINT "discount_campaigns_window_check" CHECK ("endsAt" > "startsAt");
ALTER TABLE "discount_campaigns" ADD CONSTRAINT "discount_campaigns_status_check" CHECK ("status" IN ('Draft', 'Active', 'Paused', 'Ended'));
ALTER TABLE "email_campaigns" ADD CONSTRAINT "email_campaigns_segment_check" CHECK ("segment" IN ('FAVOURITE', 'CART', 'BOTH'));
ALTER TABLE "email_campaign_recipients" ADD CONSTRAINT "email_campaign_recipients_attempts_check" CHECK ("attempts" >= 0);
