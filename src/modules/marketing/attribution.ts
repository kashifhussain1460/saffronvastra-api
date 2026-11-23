import { prisma } from "../../database/prisma.js";

/**
 * Order attribution for email campaigns. A tracked click sets a first-party cookie holding the recipient's opaque
 * token; an order placed within ATTRIBUTION_DAYS of that click is credited to the campaign. The cookie is only used for
 * reporting: it never changes a price.
 */

export const CAMPAIGN_COOKIE = "sv_ec";
export const ATTRIBUTION_DAYS = 7;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export interface Attribution {
  recipientId: string;
  emailCampaignId: string;
}

export async function resolveAttribution(token: string | null | undefined): Promise<Attribution | null> {
  if (!token || !TOKEN_PATTERN.test(token)) return null;
  try {
    const recipient = await prisma.emailCampaignRecipient.findUnique({
      where: { token },
      select: { id: true, emailCampaignId: true, clickedAt: true },
    });
    if (!recipient?.clickedAt) return null;
    if (Date.now() - recipient.clickedAt.getTime() > ATTRIBUTION_DAYS * 86_400_000) return null;
    return { recipientId: recipient.id, emailCampaignId: recipient.emailCampaignId };
  } catch (error: any) {
    console.warn("[attribution] lookup failed:", error?.message);
    return null;
  }
}

/** Marks the recipient converted (first order only) and logs the event. Never throws. */
export async function recordConversion(attribution: Attribution, orderId: string) {
  try {
    const first = await prisma.emailCampaignRecipient.updateMany({
      where: { id: attribution.recipientId, convertedAt: null },
      data: { convertedAt: new Date(), convertedOrderId: orderId },
    });
    await prisma.emailCampaignEvent.create({
      data: {
        emailCampaignId: attribution.emailCampaignId,
        recipientId: attribution.recipientId,
        type: "Converted",
        detail: { orderId, firstConversion: first.count === 1 },
      },
    });
  } catch (error: any) {
    console.warn("[attribution] could not record a conversion:", error?.message);
  }
}
