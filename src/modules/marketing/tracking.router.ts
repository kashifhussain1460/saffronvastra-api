import express, { Router, Request, Response } from "express";
import { prisma } from "../../database/prisma.js";
import { env } from "../../config/env.js";
import { ATTRIBUTION_DAYS, CAMPAIGN_COOKIE } from "./attribution.js";
import { suppressMarketing } from "./consent.js";

/**
 * Public endpoints behind the links in sale emails (mounted at /api/v1/email, reached through the storefront domain):
 *   GET  /o/:token.gif         open pixel
 *   GET  /c/:token?u=/path     tracked click -> redirect to a page of this site only
 *   GET  /unsubscribe/:token   -> the storefront confirmation page (a GET never unsubscribes: link scanners fetch GETs)
 *   POST /unsubscribe/:token   one-click unsubscribe (RFC 8058, from the List-Unsubscribe header)
 *   POST /unsubscribe          { token } from the storefront confirmation page
 * Tokens are 64 random hex characters. Unknown tokens are handled quietly; nothing here reveals an address.
 */
export const emailTrackingRouter = Router();

const TOKEN = /^[a-f0-9]{64}$/;
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const site = () => env.APP_URL.replace(/\/$/, "");

/**
 * Only a path on this site may be the target (no other host, no protocol-relative "//", no backslashes or control
 * characters), so the tracker can never be used as an open redirect.
 */
export function safeRedirectPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const value = raw.trim();
  if (!value.startsWith("/") || value.startsWith("//") || value.length > 500) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://example.invalid");
    if (url.origin !== "https://example.invalid") return "/";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}

function withUtm(path: string, emailCampaignId: string | null) {
  const url = new URL(path, "https://example.invalid");
  if (!url.searchParams.has("utm_source")) {
    url.searchParams.set("utm_source", "email");
    url.searchParams.set("utm_medium", "sale_campaign");
    if (emailCampaignId) url.searchParams.set("utm_campaign", emailCampaignId);
  }
  return url.pathname + url.search + url.hash;
}

emailTrackingRouter.get("/o/:file", async (req: Request, res: Response) => {
  const token = String(req.params.file || "").replace(/\.gif$/, "");
  res.set({ "Content-Type": "image/gif", "Cache-Control": "no-store, no-cache, must-revalidate, private", "Content-Length": String(PIXEL.length) });
  res.status(200).end(PIXEL);
  if (!TOKEN.test(token)) return;
  try {
    const r = await prisma.emailCampaignRecipient.findUnique({ where: { token }, select: { id: true, emailCampaignId: true, openedAt: true } });
    if (!r || r.openedAt) return;
    const first = await prisma.emailCampaignRecipient.updateMany({ where: { id: r.id, openedAt: null }, data: { openedAt: new Date() } });
    if (first.count) await prisma.emailCampaignEvent.create({ data: { emailCampaignId: r.emailCampaignId, recipientId: r.id, type: "Opened" } });
  } catch (error: any) {
    console.warn("[email-tracking] open not recorded:", error?.message);
  }
});

emailTrackingRouter.get("/c/:token", async (req: Request, res: Response) => {
  const token = String(req.params.token || "");
  const path = safeRedirectPath(req.query.u);
  let campaignId: string | null = null;
  if (TOKEN.test(token)) {
    try {
      const r = await prisma.emailCampaignRecipient.findUnique({ where: { token }, select: { id: true, emailCampaignId: true, clickedAt: true, openedAt: true } });
      if (r) {
        campaignId = r.emailCampaignId;
        const now = new Date();
        await prisma.emailCampaignRecipient.update({
          where: { id: r.id },
          // the latest click starts the attribution window; a click also proves the email was opened
          data: { clickedAt: now, ...(r.openedAt ? {} : { openedAt: now }) },
        });
        if (!r.clickedAt) await prisma.emailCampaignEvent.create({ data: { emailCampaignId: r.emailCampaignId, recipientId: r.id, type: "Clicked", detail: { path } } });
        res.cookie(CAMPAIGN_COOKIE, token, {
          httpOnly: true,
          sameSite: "lax",
          secure: env.NODE_ENV === "production",
          maxAge: ATTRIBUTION_DAYS * 86_400_000,
          path: "/",
        });
      }
    } catch (error: any) {
      console.warn("[email-tracking] click not recorded:", error?.message);
    }
  }
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  return res.redirect(302, `${site()}${withUtm(path, campaignId)}`);
});

export async function unsubscribeByToken(token: string): Promise<"done" | "unknown"> {
  if (!TOKEN.test(token)) return "unknown";
  const r = await prisma.emailCampaignRecipient.findUnique({
    where: { token },
    select: { id: true, emailCampaignId: true, userId: true, email: true, unsubscribedAt: true, user: { select: { email: true } } },
  });
  if (!r) return "unknown";
  await suppressMarketing(r.user?.email || r.email, "Unsubscribed", `email-campaign:${r.emailCampaignId}`, r.userId);
  if (!r.unsubscribedAt) {
    await prisma.$transaction([
      prisma.emailCampaignRecipient.update({ where: { id: r.id }, data: { unsubscribedAt: new Date() } }),
      prisma.emailCampaignEvent.create({ data: { emailCampaignId: r.emailCampaignId, recipientId: r.id, type: "Unsubscribed" } }),
      // nothing else still waiting in any send goes to this customer
      prisma.emailCampaignRecipient.updateMany({ where: { userId: r.userId, status: "Pending" }, data: { status: "Skipped", skipReason: "Unsubscribed" } }),
    ]);
  }
  return "done";
}

emailTrackingRouter.get("/unsubscribe/:token", (req: Request, res: Response) => {
  const token = String(req.params.token || "");
  res.set("Cache-Control", "no-store");
  return res.redirect(302, `${site()}/email/unsubscribe${TOKEN.test(token) ? `?token=${token}` : ""}`);
});

const formBody = express.urlencoded({ extended: false, limit: "2kb" });

emailTrackingRouter.post("/unsubscribe/:token", formBody, async (req: Request, res: Response) => {
  try {
    const result = await unsubscribeByToken(String(req.params.token || ""));
    // RFC 8058: the mail provider only needs a 2xx; an unknown token is answered the same way
    return res.status(200).json({ status: "success", data: { result } });
  } catch (error: any) {
    console.error("[email-tracking] one-click unsubscribe failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Please try again." });
  }
});

emailTrackingRouter.post("/unsubscribe", async (req: Request, res: Response) => {
  try {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const result = await unsubscribeByToken(token);
    if (result === "unknown") return res.status(404).json({ status: "error", message: "This unsubscribe link is not valid or has expired." });
    return res.json({ status: "success", message: "You have been unsubscribed from offers by email." });
  } catch (error: any) {
    console.error("[email-tracking] unsubscribe failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Something went wrong. Please try again." });
  }
});
