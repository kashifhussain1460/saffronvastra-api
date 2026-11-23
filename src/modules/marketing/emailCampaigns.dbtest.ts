import "../../test/localDb.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../database/prisma.js";
import { addToCart, addToWishlist, createCustomer, createProduct, hoursFromNow } from "../../test/fixtures.js";
import { createCampaignSchema } from "../discounts/discounts.schema.js";
import { changeDiscountCampaignStatus, createDiscountCampaign } from "../discounts/discounts.service.js";
import { cancelEmailCampaign, createEmailCampaign, queueEmailCampaign, retryFailedRecipients, startSending } from "./emailCampaigns.service.js";
import { previewAudience } from "./audience.js";
import { recoverStaleRecipients, runEmailWorker, setWorkerAutoStart, type Sender } from "./emailWorker.js";
import { unsubscribeByToken } from "./tracking.router.js";
import { recordConversion, resolveAttribution } from "./attribution.js";
import { suppressMarketing } from "./consent.js";

/** A mail server stand-in: records every message, fails the addresses it is told to fail. */
function fakeSender(failFor: Set<string> = new Set()) {
  const sent: Array<{ to: string; subject: string; html: string; relatedId: string }> = [];
  const sender: Sender = async ({ to, message, relatedId }) => {
    if (failFor.has(to)) return { status: "Failed", error: "421 try again later" };
    sent.push({ to, subject: message.subject, html: message.html, relatedId });
    return { status: "Sent", id: `msg-${sent.length}` };
  };
  return { sender, sent };
}

const run = (sender: Sender) => runEmailWorker({ budgetMs: 20_000, batchSize: 5, sendDelayMs: 0, sender });

async function liveSale(productIds: string[]) {
  const sale = await createDiscountCampaign(
    createCampaignSchema.parse({
      name: `Email Sale ${Date.now()}`,
      discountType: "PERCENTAGE",
      value: 15,
      startsAt: hoursFromNow(-1).toISOString(),
      endsAt: hoursFromNow(24).toISOString(),
      productIds,
    }),
    null
  );
  return changeDiscountCampaignStatus(sale.id, "activate", sale.version, null);
}

describe("sale emails: audience, queue, worker, consent and tracking", () => {
  let product: Awaited<ReturnType<typeof createProduct>>;
  let saleId: string;
  const c: Record<string, Awaited<ReturnType<typeof createCustomer>>> = {};

  before(async () => {
    setWorkerAutoStart(false);
    product = await createProduct({ priceMinor: 800000 });
    const notInSale = await createProduct({ priceMinor: 300000 });
    saleId = (await liveSale([product.id])).id;

    c.favConsent = await createCustomer({ marketing: true });
    c.cartNewsletter = await createCustomer({ newsletter: true });
    c.both = await createCustomer({ marketing: true });
    c.unverified = await createCustomer({ verified: false, marketing: true });
    c.noConsent = await createCustomer({});
    c.optedOut = await createCustomer({ marketing: false });
    c.suppressed = await createCustomer({ marketing: true, suppressed: true });
    c.staff = await createCustomer({ marketing: true, admin: true });
    c.suspended = await createCustomer({ marketing: true, status: "SUSPENDED" });
    c.bought = await createCustomer({ marketing: true });
    c.otherProduct = await createCustomer({ marketing: true });

    for (const k of ["favConsent", "both", "unverified", "noConsent", "optedOut", "suppressed", "staff", "suspended", "bought"]) await addToWishlist(c[k].id, product.id);
    for (const k of ["cartNewsletter", "both"]) await addToCart(c[k].id, product.variants[0].id);
    await addToWishlist(c.otherProduct.id, notInSale.id);

    // "bought" already ordered the sale product
    const order = await prisma.order.create({
      data: { orderNumber: `T${Date.now()}`.slice(0, 12), userId: c.bought.id, subtotalMinor: 800000, totalMinor: 800000, shippingAddress: {}, paymentMethod: { provider: "COD" } },
    });
    await prisma.orderItem.create({
      data: { orderId: order.id, productVariantId: product.variants[0].id, productTitle: product.title, productSlug: product.slug, productImage: "", sku: product.variants[0].sku, size: "M", colour: "Maroon", unitPriceMinor: 800000, lineTotalMinor: 800000 },
    });
  });

  it("previews who would receive it, and why the others would not", async () => {
    const preview = await previewAudience(saleId, "BOTH");
    // matched = everyone with the product in favourites or cart who has not bought it
    assert.equal(preview.matched, 9);
    assert.equal(preview.eligible, 3);
    assert.deepEqual(preview.bySource, { FAVOURITE: 1, CART: 1, BOTH: 1 });
    assert.deepEqual(preview.excluded, { staff: 1, inactive: 1, unverified: 1, noConsent: 2, suppressed: 1, alreadyQueued: 0 });
    assert.equal((await previewAudience(saleId, "CART")).eligible, 2);
    assert.equal((await previewAudience(saleId, "FAVOURITE")).eligible, 2);
  });

  it("queues each customer once, and never twice for the same sale", async () => {
    const first = await createEmailCampaign({ discountCampaignId: saleId, name: "First", subject: "Your favourite is on sale", preheader: null, headline: null, intro: "Hand embroidered.", segment: "BOTH" }, null);
    const sending = await startSending(first.id, { kick: false });
    assert.equal(sending.status, "Sending");
    assert.equal(sending.recipientCount, 3);

    const second = await createEmailCampaign({ discountCampaignId: saleId, name: "Second", subject: "Reminder", preheader: null, headline: null, intro: null, segment: "BOTH" }, null);
    const again = await startSending(second.id, { kick: false });
    assert.equal(again.recipientCount, 0, "already queued for this sale");
    assert.equal(again.status, "Completed");
    assert.equal(await prisma.emailCampaignRecipient.count({ where: { discountCampaignId: saleId } }), 3);
  });

  it("sends in the background with live prices, retries a temporary failure, and re-checks consent before each send", async () => {
    const campaign = await prisma.emailCampaign.findFirstOrThrow({ where: { discountCampaignId: saleId, name: "First" } });
    // consent withdrawn after queueing: must be skipped
    await suppressMarketing(c.both.email, "Unsubscribed", "test", c.both.id);
    const { sender, sent } = fakeSender(new Set([c.cartNewsletter.email]));
    const result = await run(sender);
    assert.equal(result.sent, 1);
    assert.equal(result.retried, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, c.favConsent.email);
    assert.ok(sent[0].html.includes("₹6,800"), "15% off ₹8,000");
    assert.ok(sent[0].html.includes("₹8,000"));

    const rows = await prisma.emailCampaignRecipient.findMany({ where: { emailCampaignId: campaign.id } });
    const by = (userId: string) => rows.find((r) => r.userId === userId)!;
    assert.equal(by(c.favConsent.id).status, "Sent");
    assert.equal(by(c.both.id).status, "Skipped");
    assert.equal(by(c.both.id).skipReason, "Unsubscribed or suppressed");
    const retry = by(c.cartNewsletter.id);
    assert.equal(retry.status, "Pending");
    assert.equal(retry.attempts, 1);
    assert.ok(retry.nextAttemptAt > new Date(), "waits before the retry");

    // the retry becomes due: delivered the second time, never twice to the others
    await prisma.emailCampaignRecipient.update({ where: { id: retry.id }, data: { nextAttemptAt: new Date() } });
    const second = fakeSender();
    const r2 = await run(second.sender);
    assert.equal(r2.sent, 1);
    assert.deepEqual(second.sent.map((s) => s.to), [c.cartNewsletter.email]);
    const done = await prisma.emailCampaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(done.status, "Completed");
    assert.deepEqual([done.sentCount, done.skippedCount, done.failedCount], [2, 1, 0]);
  });

  it("marks a recipient Failed after the last attempt and can retry failures on request", async () => {
    const p = await createProduct({ priceMinor: 500000 });
    const sale = await liveSale([p.id]);
    const who = await createCustomer({ marketing: true });
    await addToWishlist(who.id, p.id);
    const ec = await createEmailCampaign({ discountCampaignId: sale.id, name: "Flaky", subject: "Sale", preheader: null, headline: null, intro: null, segment: "FAVOURITE" }, null);
    await startSending(ec.id, { kick: false });
    const failing = fakeSender(new Set([who.email]));
    for (let i = 0; i < 6; i++) {
      await prisma.emailCampaignRecipient.updateMany({ where: { emailCampaignId: ec.id, status: "Pending" }, data: { nextAttemptAt: new Date() } });
      await run(failing.sender);
    }
    const row = await prisma.emailCampaignRecipient.findFirstOrThrow({ where: { emailCampaignId: ec.id } });
    assert.equal(row.status, "Failed");
    assert.equal(row.attempts, 5);
    assert.equal((await retryFailedRecipients(ec.id)).retried, 1);
    const ok = fakeSender();
    await run(ok.sender);
    assert.equal(ok.sent.length, 1);
  });

  it("recovers a recipient left in Sending by a stopped worker without sending twice", async () => {
    const p = await createProduct();
    const sale = await liveSale([p.id]);
    const a = await createCustomer({ marketing: true });
    const b = await createCustomer({ marketing: true });
    await addToWishlist(a.id, p.id);
    await addToWishlist(b.id, p.id);
    const ec = await createEmailCampaign({ discountCampaignId: sale.id, name: "Crash", subject: "Sale", preheader: null, headline: null, intro: null, segment: "FAVOURITE" }, null);
    await startSending(ec.id, { kick: false });
    const rows = await prisma.emailCampaignRecipient.findMany({ where: { emailCampaignId: ec.id }, orderBy: { email: "asc" } });
    const old = new Date(Date.now() - 60 * 60_000);
    await prisma.emailCampaignRecipient.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { status: "Sending", lockedAt: old, attempts: 1 } });
    // the first one had reached the mail step (a message was stored); the second had not
    await prisma.emailMessage.create({ data: { to: rows[0].email, template: "sale-campaign", subject: "Sale", html: "", text: "", status: "Pending", relatedId: rows[0].id } });
    assert.equal(await recoverStaleRecipients(), 2);
    const after = await prisma.emailCampaignRecipient.findMany({ where: { emailCampaignId: ec.id }, orderBy: { email: "asc" } });
    assert.equal(after[0].status, "Failed", "possibly delivered: not sent again");
    assert.equal(after[1].status, "Pending", "never reached the mail server: retried");
    assert.equal((await retryFailedRecipients(ec.id)).retried, 0, "a possibly delivered email is not retried");
  });

  it("unsubscribes in one step: suppression, preference, newsletter and anything still queued", async () => {
    const r = await prisma.emailCampaignRecipient.findFirstOrThrow({ where: { userId: c.favConsent.id, discountCampaignId: saleId } });
    // something else still queued for this customer
    const p = await createProduct();
    const sale = await liveSale([p.id]);
    await addToWishlist(c.favConsent.id, p.id);
    const ec = await createEmailCampaign({ discountCampaignId: sale.id, name: "Later", subject: "Sale", preheader: null, headline: null, intro: null, segment: "FAVOURITE" }, null);
    await startSending(ec.id, { kick: false });

    assert.equal(await unsubscribeByToken("f".repeat(64)), "unknown");
    assert.equal(await unsubscribeByToken("not-a-token"), "unknown");
    assert.equal(await unsubscribeByToken(r.token), "done");
    assert.equal(await unsubscribeByToken(r.token), "done", "a second click is harmless");

    assert.ok(await prisma.emailSuppression.findUnique({ where: { email: c.favConsent.email } }));
    const pref = await prisma.notificationPreference.findUniqueOrThrow({ where: { userId: c.favConsent.id } });
    assert.equal(pref.emailMarketing, false);
    const queued = await prisma.emailCampaignRecipient.findFirstOrThrow({ where: { emailCampaignId: ec.id, userId: c.favConsent.id } });
    assert.equal(queued.status, "Skipped");
    assert.equal(await prisma.emailCampaignEvent.count({ where: { recipientId: r.id, type: "Unsubscribed" } }), 1);
  });

  it("attributes an order to the email only after a click, within the window", async () => {
    const r = await prisma.emailCampaignRecipient.findFirstOrThrow({ where: { userId: c.cartNewsletter.id, discountCampaignId: saleId } });
    assert.equal(await resolveAttribution(r.token), null, "no click yet");
    await prisma.emailCampaignRecipient.update({ where: { id: r.id }, data: { clickedAt: new Date() } });
    const attribution = await resolveAttribution(r.token);
    assert.deepEqual(attribution, { recipientId: r.id, emailCampaignId: r.emailCampaignId });
    await recordConversion(attribution!, "order-1");
    await recordConversion(attribution!, "order-2");
    const after = await prisma.emailCampaignRecipient.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(after.convertedOrderId, "order-1", "the first order counts as the conversion");
    await prisma.emailCampaignRecipient.update({ where: { id: r.id }, data: { clickedAt: new Date(Date.now() - 8 * 86_400_000) } });
    assert.equal(await resolveAttribution(r.token), null, "outside the 7-day window");
  });

  it("schedules a send inside the sale window and cancels cleanly", async () => {
    const p = await createProduct();
    const sale = await liveSale([p.id]);
    const ec = await createEmailCampaign({ discountCampaignId: sale.id, name: "Scheduled", subject: "Sale", preheader: null, headline: null, intro: null, segment: "BOTH" }, null);
    await assert.rejects(queueEmailCampaign(ec.id, hoursFromNow(48)), (e: any) => e.statusCode === 400);
    const scheduled = await queueEmailCampaign(ec.id, hoursFromNow(2));
    assert.equal(scheduled.status, "Scheduled");
    const cancelled = await cancelEmailCampaign(ec.id);
    assert.equal(cancelled.status, "Cancelled");
    await assert.rejects(queueEmailCampaign(ec.id, null), (e: any) => e.statusCode === 409);
  });

  it("does not send for a sale that is not switched on", async () => {
    const p = await createProduct();
    const draftSale = await createDiscountCampaign(
      createCampaignSchema.parse({ name: "Draft sale", discountType: "PERCENTAGE", value: 10, startsAt: hoursFromNow(-1).toISOString(), endsAt: hoursFromNow(5).toISOString(), productIds: [p.id] }),
      null
    );
    const ec = await createEmailCampaign({ discountCampaignId: draftSale.id, name: "Too early", subject: "Sale", preheader: null, headline: null, intro: null, segment: "BOTH" }, null);
    await assert.rejects(queueEmailCampaign(ec.id, null), (e: any) => e.statusCode === 409);
  });
});
