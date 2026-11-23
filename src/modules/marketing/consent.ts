import { Router, Response } from "express";
import { z } from "zod";
import { prisma } from "../../database/prisma.js";
import { requireAuth, type AuthenticatedRequest } from "../../common/auth.middleware.js";

/**
 * Marketing consent.
 *
 * A customer receives marketing email (sale alerts on their favourites / bag) only when:
 *   - they opted in: the account setting `emailMarketing`, or a newsletter subscription with the account's address, and
 *   - the address is not on the suppression list (any unsubscribe, bounce, complaint or staff block), and
 *   - the account is active and the address is verified.
 * Opting out anywhere (account setting, unsubscribe link) suppresses the address for all marketing at once.
 */

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Stops all marketing to this address. Safe to call more than once. */
export async function suppressMarketing(email: string, reason: "Unsubscribed" | "Bounced" | "Complained" | "Manual", source: string, userId?: string | null) {
  const address = normalizeEmail(email);
  await prisma.$transaction([
    prisma.emailSuppression.upsert({ where: { email: address }, create: { email: address, reason, source }, update: {} }),
    prisma.newsletterSubscriber.updateMany({
      where: { email: { equals: address, mode: "insensitive" }, status: "Subscribed" },
      data: { status: "Unsubscribed", unsubscribedAt: new Date() },
    }),
    ...(userId
      ? [
          prisma.notificationPreference.upsert({
            where: { userId },
            create: { userId, emailMarketing: false },
            update: { emailMarketing: false },
          }),
        ]
      : []),
  ]);
}

export async function isSuppressed(email: string) {
  return Boolean(await prisma.emailSuppression.findUnique({ where: { email: normalizeEmail(email) }, select: { id: true } }));
}

/** Current consent of one account, re-checked by the email worker right before every send. */
export async function hasMarketingConsent(userId: string): Promise<{ ok: boolean; reason?: string; email?: string; firstName?: string | null }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      status: true,
      emailVerifiedAt: true,
      notificationPref: { select: { emailMarketing: true } },
      profile: { select: { displayName: true } },
    },
  });
  if (!user) return { ok: false, reason: "Account deleted" };
  if (user.status !== "ACTIVE") return { ok: false, reason: "Account not active" };
  if (!user.emailVerifiedAt) return { ok: false, reason: "Email not verified" };
  const email = normalizeEmail(user.email);
  if (await isSuppressed(email)) return { ok: false, reason: "Unsubscribed or suppressed" };
  let consent = user.notificationPref?.emailMarketing === true;
  if (!consent) {
    consent = Boolean(
      await prisma.newsletterSubscriber.findFirst({ where: { email: { equals: email, mode: "insensitive" }, status: "Subscribed" }, select: { id: true } })
    );
  }
  if (!consent) return { ok: false, reason: "No marketing consent" };
  return { ok: true, email, firstName: firstNameOf(user.profile?.displayName) };
}

export function firstNameOf(displayName: string | null | undefined) {
  const first = String(displayName || "").trim().split(/\s+/)[0] || "";
  return first ? first.slice(0, 40) : null;
}

// ---------------------------------------------------------------------------------------------
// /api/v1/me/marketing-consent: the customer's own switch
// ---------------------------------------------------------------------------------------------

export const myMarketingConsentRouter = Router();
myMarketingConsentRouter.use(requireAuth);

async function currentConsent(userId: string, email: string) {
  const [pref, suppressed, subscribed] = await Promise.all([
    prisma.notificationPreference.findUnique({ where: { userId }, select: { emailMarketing: true } }),
    isSuppressed(email),
    prisma.newsletterSubscriber.findFirst({ where: { email: { equals: email, mode: "insensitive" }, status: "Subscribed" }, select: { id: true } }),
  ]);
  return { emailMarketing: !suppressed && (pref?.emailMarketing === true || Boolean(subscribed)) };
}

myMarketingConsentRouter.get("/", async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json({ status: "success", data: await currentConsent(req.user!.id, req.user!.email) });
  } catch (error: any) {
    console.error("[consent] load failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your email preferences could not be loaded." });
  }
});

myMarketingConsentRouter.put("/", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = z.object({ emailMarketing: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ status: "error", message: "Choose whether to receive offers by email." });
  const userId = req.user!.id;
  const email = normalizeEmail(req.user!.email);
  try {
    if (parsed.data.emailMarketing) {
      await prisma.$transaction([
        prisma.notificationPreference.upsert({ where: { userId }, create: { userId, emailMarketing: true }, update: { emailMarketing: true } }),
        // opting in again lifts an earlier unsubscribe; bounces and complaints stay blocked
        prisma.emailSuppression.deleteMany({ where: { email, reason: { in: ["Unsubscribed"] } } }),
      ]);
    } else {
      await suppressMarketing(email, "Unsubscribed", "account-settings", userId);
    }
    return res.json({
      status: "success",
      message: parsed.data.emailMarketing ? "You will receive offers by email." : "You will no longer receive offers by email.",
      data: await currentConsent(userId, email),
    });
  } catch (error: any) {
    console.error("[consent] save failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your email preferences could not be saved." });
  }
});
