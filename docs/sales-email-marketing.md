# Sales, discounts and sale emails

Admin > Marketing has four screens for this module:

- **Sales Dashboard** at `/admin/marketing/sales`
- **Discounts** at `/admin/marketing/discounts`
- **Email Campaigns** at `/admin/marketing/email-campaigns`
- **Promo Codes**, the existing coupons screen

## How a sale works

1. **Create a draft.** In **Discounts > New sale**, set the name, the discount, the dates and the pieces. A draft changes nothing on the shop.
2. **Switch it on.** From then on, the pieces show the sale price everywhere between the start and end dates:
   - product cards, the product page, search and collections;
   - the cart and checkout;
   - the structured data (an `Offer` price plus a `StrikethroughPrice`);
   - the Google and Pinterest product feed.
3. **Pause, resume or end it** at any time. Pausing or ending a sale also stops any of its emails still waiting in the queue. Ended sales are kept for reporting; only drafts can be deleted.

### Pricing rules

All pricing comes from `src/modules/discounts/pricing.ts`, the only place that computes a sale price.

- **Discount types.** A sale is either a percentage (1–90%, with an optional cap per piece) or a fixed amount off each piece.
- **Rounding.** The saving is rounded down to whole rupees, and a price never drops below ₹1. The price on the shop is therefore exactly the price checkout charges.
- **One sale per piece.** A piece can be in only one switched-on sale at a time. Switching on a sale that overlaps another on the same piece is refused (409 `SALE_OVERLAP`). These checks run one at a time under a database lock, so two admins cannot both pass.
- **Promo codes.** Whether a promo code can be added on top is a setting on each sale ("Allow promo codes on top"). When it is off, a code only applies to the pieces in the bag that are not on that sale.
- **Prices come from the server, never the browser.** The cart, the quote and the order all re-price from the database.
  - When an order is placed, the sale must still be running inside the order's transaction.
  - The storefront sends the total the customer saw (`expectedTotalMinor`). If the server total differs, for example because a sale just ended, the order is refused with 409 `PRICE_CHANGED` and the checkout shows the new total.
- **Order history is fixed at purchase.** Each order line stores its regular price (`originalUnitPriceMinor`), the sale saving on the line (`promotionDiscountMinor`) and which sale it came from (`discountCampaignId`, `discountCampaignName`). The order stores the total sale saving (`promotionDiscountMinor`). Later changes never rewrite an existing order.
- **Concurrent edits.** Every edit carries the version the admin loaded. An edit made from an older version is refused (409 `STALE_VERSION`).

### Caching

The API caches the list of switched-on sales for 30 seconds per server instance; an admin change clears it at once on the instance that made it. Shop pages are cached for 60 seconds (120 seconds on the home page), and anonymous product API responses may be served from the CDN for up to about 6 minutes (60 s fresh + 5 min stale-while-revalidate). So a sale start or end can take a few minutes to show everywhere. Checkout always reads fresh prices from the database, and the `PRICE_CHANGED` check stops an order whose total changed.

If the sales cannot be read, shop pages fall back to the last known sales (or regular prices) instead of failing; checkout refuses to price the order.

## Sale emails

In **Email Campaigns > New sale email**:

1. Choose the sale.
2. Choose who gets it: customers who **favourited** a piece, who have it **in their bag**, or **either**.
3. Write the subject, an optional headline and an optional message.
4. Check the **audience preview**. It shows how many customers will receive the email and why the others are left out.
5. **Send me a test.** The test always goes to your own admin address.
6. **Send now**, or **Schedule** a time while the sale is running.

### Who receives it

- **Signed-in customers only.** Favourites are now saved to the account when a customer is signed in (`/api/v1/me/wishlist`), and favourites saved before signing in are merged into the account. Guests are never emailed.
- **One email per customer per sale.** This is enforced by unique keys in the database, not only by the code.
- **The account must qualify.** It must be active, its email must be verified, and it must not be a staff account.
- **The customer must have opted in to offers by email.** That means either:
  - the new "Offers by email" switch under My Account > Profile (off by default), or
  - a newsletter subscription with the same address.
- **The address must not be suppressed.** Unsubscribing, turning offers off, a bounce or a staff block all suppress it, and a suppressed address is never emailed.
- **Customers who have already bought a piece are not emailed about it.** If they bought every matching piece, they are not emailed at all.

All of this is checked again immediately before each email is sent.

### Delivery

"Send" only creates one queue row per customer (`email_campaign_recipients`, in one SQL statement). A background worker (`src/modules/marketing/emailWorker.ts`) delivers them.

- **Claiming work.** The worker claims batches with `FOR UPDATE SKIP LOCKED`, so several workers can run at once without sending to the same customer twice.
- **What each email contains.** It is rendered with the customer's own sale pieces at live prices.
- **Retries.** A temporary failure is retried after 1, 5, 15 and 30 minutes, and then marked Failed. **Retry failed** sends the Failed emails again.
- **No duplicates.** If an email may already have reached the mail server (the worker stopped mid-send), it is never sent again.
- **How long a run lasts.** Each run sends for `EMAIL_CAMPAIGN_WORKER_BUDGET_MS`, then hands the rest to a new run through `/api/v1/internal/cron/email-campaigns`. That hand-over needs `CRON_SECRET`.
- **What triggers a run.** The cron in `vercel.json` runs the worker every 5 minutes (Vercel Pro): it starts scheduled sends on time, sends retries when they fall due and catches anything left over. Opening a campaign that still has work due also triggers a run.

### Tracking

- **Opens:** a 1×1 image. This is approximate: some mail apps load images automatically and others never do.
- **Clicks:** a redirect to a page of this site only, so it cannot be used as an open redirect.
  - It sets an `sv_ec` cookie (HttpOnly, 7 days).
  - An order placed within 7 days of a click is credited to the email (`orders.emailCampaignId`).
- **Unsubscribe:**
  - Every email has an unsubscribe link and a one-click `List-Unsubscribe` header (RFC 8058).
  - Opening the link (a GET) never unsubscribes, because mail scanners open links automatically. The customer confirms on `/email/unsubscribe`.

### Known limits

- **No delivery reports.** SMTP does not report bounces or complaints back to the shop. "Sent" means the mail server accepted the email. With a provider that sends webhooks (Amazon SES, SendGrid, Postmark), bounces could be added to `email_suppressions` automatically.
- **Price filters and sorting** on the shop use the regular price, not the sale price.
- **Scheduled sends start within 5 minutes** of the chosen time (the cron interval). A run with nothing to do only makes a few small database queries.

## Tests

Unit tests run without a database:

```bash
npm test
```

The database tests (`*.dbtest.ts`) write data, so they must only ever run against a **local** database. `src/test/localDb.ts` refuses to run them against any other host. To run them:

1. Start a disposable local database:

   ```bash
   docker run -d --name sv-test-pg -e POSTGRES_USER=svtest -e POSTGRES_PASSWORD=svtest -e POSTGRES_DB=sv_test -p 127.0.0.1:55439:5432 postgres:16-alpine
   ```

2. Apply the migrations to it. Set both variables, because the API prefers `APP_PRISMA_DATABASE_URL`:

   ```bash
   APP_DATABASE_URL=postgresql://svtest:svtest@127.0.0.1:55439/sv_test \
   APP_PRISMA_DATABASE_URL=postgresql://svtest:svtest@127.0.0.1:55439/sv_test \
   npx prisma migrate deploy
   ```

3. Run the tests **from a folder whose `.env` contains only test values**. The backend `.env` points at production; the guard stops the tests from writing there.

   ```bash
   node --import tsx --test src/modules/discounts/discounts.dbtest.ts src/modules/marketing/emailCampaigns.dbtest.ts src/e2e/salesEmail.dbtest.ts
   ```

The test files are:

- `src/modules/discounts/discounts.dbtest.ts`: the sale lifecycle, overlap and race checks, versioning, database constraints, the cart, the quote, promo-code stacking, the order snapshot and the `PRICE_CHANGED` check.
- `src/modules/marketing/emailCampaigns.dbtest.ts`: the audience and its exclusions, deduplication, the worker with a stand-in mail server, retries, recovery after a stopped worker, unsubscribe, attribution, scheduling and cancelling.
- `src/e2e/salesEmail.dbtest.ts`: the whole flow over real HTTP: admin access control, the sale, the shop price, a purchase with a tampered price in the request, favourites and consent, the send, click tracking, attribution, one-click unsubscribe and both dashboards.
