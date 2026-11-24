import { prisma } from "../../database/prisma.js";
import { env } from "../../config/env.js";
import { background } from "../../common/background.js";
import { sendEmail } from "../email/email.service.js";
import type { RenderedEmail } from "../email/email.templates.js";
import { applyPromotion, loadPromotionIndex } from "../discounts/pricing.js";
import { hasMarketingConsent } from "./consent.js";
import { MAX_EMAIL_PRODUCTS, saleCampaignEmail } from "./campaignEmail.js";

/**
 * The sale-email worker. Recipients are a queue in `email_campaign_recipients`:
 *
 *   Pending --claim--> Sending --send--> Sent | Skipped | Failed
 *                         \--temporary failure--> Pending (nextAttemptAt = backoff) ... until MAX_ATTEMPTS
 *
 * - Claiming uses FOR UPDATE SKIP LOCKED, so any number of workers (instances, cron, admin triggers) can run at once
 *   without two of them taking the same recipient.
 * - Right before each send everything is checked again: the send is still running, the sale is still live, the
 *   customer still consents and is not suppressed, and still has sale products they have not bought.
 * - At most once: a recipient whose previous attempt may have reached the mail server (a stored message exists) is
 *   never sent again; only attempts that provably did not send are retried.
 * - Runs in the background (never inside a customer's page request) for a time budget, then hands over to a fresh run.
 */

export type Sender = (args: { to: string; message: RenderedEmail; relatedId: string }) => Promise<{ status: string; error?: string | null; id?: string } | null>;

const defaultSender: Sender = (args) => sendEmail({ to: args.to, template: "sale-campaign", message: args.message, relatedId: args.relatedId });

const STALE_LOCK_MS = 10 * 60_000;
export const STOPPED_MID_SEND = "The previous attempt stopped mid-send";
const CHAIN_IF_DUE_WITHIN_MS = 10 * 60_000;

/** Wait before retry number `attempt` (1-based): 1, 5, 15, 30, 60 minutes. */
export function retryDelayMs(attempt: number) {
  const minutes = [1, 5, 15, 30, 60];
  return minutes[Math.min(Math.max(attempt, 1), minutes.length) - 1] * 60_000;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface ClaimedRow {
  id: string;
  emailCampaignId: string;
  discountCampaignId: string | null;
  userId: string;
  source: string;
  productIds: string[];
  attempts: number;
  token: string;
}

async function claimBatch(limit: number): Promise<ClaimedRow[]> {
  return prisma.$queryRaw<ClaimedRow[]>`
    UPDATE "email_campaign_recipients" r
       SET "status" = 'Sending', "lockedAt" = now(), "attempts" = r."attempts" + 1, "updatedAt" = now()
     WHERE r."id" IN (
       SELECT r2."id"
         FROM "email_campaign_recipients" r2
         JOIN "email_campaigns" c ON c."id" = r2."emailCampaignId"
        WHERE r2."status" = 'Pending' AND r2."nextAttemptAt" <= now() AND c."status" = 'Sending'
        ORDER BY r2."nextAttemptAt", r2."id"
        LIMIT ${limit}
        FOR UPDATE OF r2 SKIP LOCKED)
    RETURNING r."id", r."emailCampaignId", r."discountCampaignId", r."userId", r."source", r."productIds", r."attempts", r."token"`;
}

/**
 * Recipients stuck in Sending (the worker stopped mid-send). If a message was recorded for them the mail server may
 * already have it, so they are closed as Sent/Failed from that record instead of being sent twice; otherwise retried.
 */
export async function recoverStaleRecipients() {
  const stale = await prisma.emailCampaignRecipient.findMany({
    where: { status: "Sending", lockedAt: { lt: new Date(Date.now() - STALE_LOCK_MS) } },
    select: { id: true, emailCampaignId: true },
    take: 200,
  });
  for (const r of stale) {
    const message = await prisma.emailMessage.findFirst({ where: { relatedId: r.id }, orderBy: { createdAt: "desc" }, select: { id: true, status: true } });
    if (message) {
      const sent = message.status === "Sent";
      await prisma.emailCampaignRecipient.updateMany({
        where: { id: r.id, status: "Sending" },
        data: sent
          ? { status: "Sent", sentAt: new Date(), emailMessageId: message.id, lockedAt: null }
          : { status: "Failed", lastError: `${STOPPED_MID_SEND}; not retried to avoid a duplicate email.`, emailMessageId: message.id, lockedAt: null },
      });
    } else {
      await prisma.emailCampaignRecipient.updateMany({ where: { id: r.id, status: "Sending" }, data: { status: "Pending", lockedAt: null, nextAttemptAt: new Date() } });
    }
  }
  return stale.length;
}

async function finish(id: string, emailCampaignId: string, data: Record<string, unknown>, event: { type: string; detail?: unknown }) {
  await prisma.$transaction([
    prisma.emailCampaignRecipient.update({ where: { id }, data: { ...data, lockedAt: null } }),
    prisma.emailCampaignEvent.create({ data: { emailCampaignId, recipientId: id, type: event.type, detail: (event.detail ?? undefined) as any } }),
  ]);
}

type Outcome = "sent" | "skipped" | "failed" | "retry" | "cancelled";

async function processRecipient(r: ClaimedRow, sender: Sender, cache: Map<string, any>): Promise<Outcome> {
  const skip = async (reason: string): Promise<Outcome> => {
    await finish(r.id, r.emailCampaignId, { status: "Skipped", skipReason: reason }, { type: "Skipped", detail: { reason } });
    return "skipped";
  };

  // 1. the send and its sale
  let campaign = cache.get(r.emailCampaignId);
  if (!campaign) {
    campaign = await prisma.emailCampaign.findUnique({ where: { id: r.emailCampaignId }, include: { discountCampaign: true } });
    cache.set(r.emailCampaignId, campaign);
  }
  if (!campaign || campaign.status !== "Sending") {
    await finish(r.id, r.emailCampaignId, { status: "Cancelled", skipReason: "Send cancelled" }, { type: "Cancelled" });
    return "cancelled";
  }
  const sale = campaign.discountCampaign;
  const now = new Date();
  if (!sale || sale.status !== "Active" || sale.startsAt > now || sale.endsAt <= now) return skip("Sale not running");

  // 2. consent, re-checked at the last moment
  const consent = await hasMarketingConsent(r.userId);
  if (!consent.ok) return skip(consent.reason || "No marketing consent");

  // 3. the customer's sale pieces: still in the sale, published, not bought since they were queued
  const [inSale, purchased] = await Promise.all([
    prisma.discountCampaignProduct.findMany({
      where: { campaignId: sale.id, productId: { in: r.productIds }, product: { status: "Active", deletedAt: null } },
      select: { product: { select: { id: true, title: true, slug: true, basePriceMinor: true, images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true, isCover: true } } } } },
    }),
    prisma.orderItem.findMany({
      where: { order: { userId: r.userId, deletedAt: null, status: { not: "Cancelled" } }, productVariant: { productId: { in: r.productIds } } },
      select: { productVariant: { select: { productId: true } } },
    }),
  ]);
  const bought = new Set(purchased.map((p) => p.productVariant?.productId).filter(Boolean));
  let promotions = cache.get("__promotions");
  if (!promotions) {
    promotions = await loadPromotionIndex({ fresh: true });
    cache.set("__promotions", promotions);
  }
  const products = inSale
    .map(({ product }) => product)
    .filter((p) => !bought.has(p.id))
    .map((p) => {
      const priced = applyPromotion(p, promotions, now) as any;
      return {
        title: p.title,
        slug: p.slug,
        image: p.images[0]?.url ?? null,
        priceMinor: p.basePriceMinor,
        salePriceMinor: priced.basePriceMinor,
      };
    })
    .filter((p) => p.salePriceMinor < p.priceMinor)
    .slice(0, MAX_EMAIL_PRODUCTS);
  if (products.length === 0) return skip(bought.size ? "Already purchased" : "No sale products left");

  // 4. render and send
  const message = saleCampaignEmail({
    subject: campaign.subject,
    preheader: campaign.preheader,
    headline: campaign.headline,
    intro: campaign.intro,
    firstName: consent.firstName,
    saleName: sale.name,
    endsAt: sale.endsAt,
    source: (["FAVOURITE", "CART", "BOTH"].includes(r.source) ? r.source : "FAVOURITE") as any,
    products,
    token: r.token,
  });
  const result = await sender({ to: consent.email!, message, relatedId: r.id });

  if (result?.status === "Sent") {
    await finish(r.id, r.emailCampaignId, { status: "Sent", sentAt: new Date(), emailMessageId: result.id ?? null, lastError: null }, { type: "Sent" });
    return "sent";
  }
  if (result?.status === "Skipped") {
    // no mail provider configured, or a reserved test address: recorded, never delivered
    return skip(result.error || "Not delivered");
  }
  if (!result) {
    await finish(r.id, r.emailCampaignId, { status: "Failed", lastError: "Invalid email address" }, { type: "Failed", detail: { error: "Invalid email address" } });
    return "failed";
  }
  const error = String(result.error || "Delivery failed").slice(0, 300);
  if (r.attempts < Math.max(1, env.EMAIL_CAMPAIGN_MAX_ATTEMPTS)) {
    const next = new Date(Date.now() + retryDelayMs(r.attempts));
    await finish(r.id, r.emailCampaignId, { status: "Pending", nextAttemptAt: next, lastError: error }, { type: "Retried", detail: { attempt: r.attempts, error, nextAttemptAt: next } });
    return "retry";
  }
  await finish(r.id, r.emailCampaignId, { status: "Failed", lastError: error }, { type: "Failed", detail: { attempt: r.attempts, error } });
  return "failed";
}

/** Recounts a send from its recipients and closes it when nothing is left to send. */
export async function refreshCampaignCounters(emailCampaignId: string) {
  const groups = await prisma.emailCampaignRecipient.groupBy({ by: ["status"], where: { emailCampaignId }, _count: { _all: true } });
  const count = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
  const total = groups.reduce((sum, g) => sum + g._count._all, 0);
  const open = count("Pending") + count("Sending");
  await prisma.emailCampaign.update({
    where: { id: emailCampaignId },
    data: { recipientCount: total, sentCount: count("Sent"), failedCount: count("Failed"), skippedCount: count("Skipped") },
  });
  if (open === 0) {
    await prisma.emailCampaign.updateMany({ where: { id: emailCampaignId, status: "Sending" }, data: { status: "Completed", completedAt: new Date() } });
  }
}

/** Starts every scheduled send whose time has come. */
async function startDueScheduled() {
  const due = await prisma.emailCampaign.findMany({ where: { status: "Scheduled", scheduledAt: { lte: new Date() } }, select: { id: true }, take: 20 });
  if (due.length === 0) return 0;
  const { startSending } = await import("./emailCampaigns.service.js");
  for (const c of due) {
    try {
      await startSending(c.id, { kick: false });
    } catch (error: any) {
      console.error("[email-worker] could not start a scheduled send:", error?.message);
    }
  }
  return due.length;
}

export interface WorkerResult {
  started: number;
  recovered: number;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  retried: number;
  /** Recipients still waiting, and when the earliest one is due. */
  pending: number;
  nextDueAt: Date | null;
}

export async function runEmailWorker(opts: { budgetMs?: number; batchSize?: number; sendDelayMs?: number; sender?: Sender } = {}): Promise<WorkerResult> {
  const deadline = Date.now() + (opts.budgetMs ?? env.EMAIL_CAMPAIGN_WORKER_BUDGET_MS);
  const batchSize = Math.max(1, opts.batchSize ?? env.EMAIL_CAMPAIGN_BATCH_SIZE);
  const delay = opts.sendDelayMs ?? env.EMAIL_CAMPAIGN_SEND_DELAY_MS;
  const sender = opts.sender ?? defaultSender;
  const result: WorkerResult = { started: 0, recovered: 0, processed: 0, sent: 0, skipped: 0, failed: 0, retried: 0, pending: 0, nextDueAt: null };

  result.started = await startDueScheduled();
  result.recovered = await recoverStaleRecipients();
  const touched = new Set<string>();

  while (Date.now() < deadline) {
    const batch = await claimBatch(batchSize);
    if (batch.length === 0) break;
    const cache = new Map<string, any>();
    for (const r of batch) {
      touched.add(r.emailCampaignId);
      let outcome: Outcome;
      try {
        outcome = await processRecipient(r, sender, cache);
      } catch (error: any) {
        // an unexpected error is a failed attempt (retried with backoff), never a crash of the whole run
        console.error("[email-worker] recipient failed:", error?.message);
        const retry = r.attempts < Math.max(1, env.EMAIL_CAMPAIGN_MAX_ATTEMPTS);
        await prisma.emailCampaignRecipient
          .update({
            where: { id: r.id },
            data: retry
              ? { status: "Pending", lockedAt: null, nextAttemptAt: new Date(Date.now() + retryDelayMs(r.attempts)), lastError: "Internal error" }
              : { status: "Failed", lockedAt: null, lastError: "Internal error" },
          })
          .catch(() => undefined);
        outcome = retry ? "retry" : "failed";
      }
      result.processed++;
      if (outcome === "sent") result.sent++;
      else if (outcome === "skipped" || outcome === "cancelled") result.skipped++;
      else if (outcome === "failed") result.failed++;
      else result.retried++;
      if (delay > 0) await sleep(delay);
    }
    for (const id of touched) await refreshCampaignCounters(id).catch((e) => console.error("[email-worker] counters:", e?.message));
  }

  const waiting = await prisma.emailCampaignRecipient.aggregate({
    where: { status: "Pending", emailCampaign: { status: "Sending" } },
    _count: { _all: true },
    _min: { nextAttemptAt: true },
  });
  result.pending = waiting._count._all;
  result.nextDueAt = waiting._min.nextAttemptAt ?? null;
  return result;
}

// ---------------------------------------------------------------------------------------------
// Triggering
// ---------------------------------------------------------------------------------------------

let runningHere = false;
let autoStart = true;

/** Tests run the worker themselves (with a stand-in mail server) and switch the automatic background runs off. */
export function setWorkerAutoStart(on: boolean) {
  autoStart = on;
}

/**
 * Starts a worker run in the background (after the admin's request has been answered). When work is left over, the
 * run hands over to a fresh invocation of the internal worker endpoint (authorised with CRON_SECRET), so a large send
 * continues across function time limits. The daily cron and the admin screens trigger it too, as a safety net.
 */
export function kickEmailWorker() {
  if (!autoStart || runningHere) return;
  runningHere = true;
  background(
    (async () => {
      try {
        const result = await runEmailWorker();
        if (result.processed || result.started || result.recovered) console.log("[email-worker] run finished", JSON.stringify(result));
        // free this instance first: the hand-over request may be served by this same instance
        runningHere = false;
        await chainIfNeeded(result);
      } catch (error: any) {
        console.error("[email-worker] run failed:", error?.message);
      } finally {
        runningHere = false;
      }
    })()
  );
}

async function chainIfNeeded(result: WorkerResult) {
  if (!result.pending || !result.nextDueAt) return;
  const dueIn = result.nextDueAt.getTime() - Date.now();
  if (dueIn > CHAIN_IF_DUE_WITHIN_MS) return; // later retries are picked up by the cron or the next admin action
  if (env.CRON_SECRET) {
    const base = (env.PUBLIC_API_URL || env.APP_URL).replace(/\/$/, "");
    try {
      await fetch(`${base}/api/v1/internal/cron/email-campaigns`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.CRON_SECRET}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (error: any) {
      // the request may time out once the next run has started; the cron catches anything missed
      if (error?.name !== "TimeoutError") console.warn("[email-worker] hand-over failed:", error?.message);
    }
  } else if (!env.VERCEL) {
    // long-running local server without a cron secret: continue in this process
    setTimeout(kickEmailWorker, Math.max(1_000, dueIn));
  }
}
