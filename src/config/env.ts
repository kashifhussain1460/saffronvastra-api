import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.string().default("4000").transform((val) => parseInt(val, 10)),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  APP_DATABASE_URL: z.string().min(1, "APP_DATABASE_URL is required"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  COOKIE_SECRET: z.string().optional(),
  // Which proxies may set X-Forwarded-For (Express "trust proxy"). The storefront proxies the API from the same host.
  TRUST_PROXY: z.string().default("loopback"),
  // Administrator sessions are shorter than customer sessions (hours).
  ADMIN_SESSION_MAX_AGE_HOURS: z.string().default("12").transform((val) => parseInt(val, 10)),
  SESSION_MAX_AGE_DAYS: z.string().default("30").transform((val) => parseInt(val, 10)),

  // Email. Without SMTP_HOST nothing is sent: every message is still recorded and shown in the admin email log.
  APP_URL: z.string().default("http://localhost:3000"), // public address of the storefront, used in email links
  // Sender. When EMAIL_FROM is empty it is built from SMTP_FROM_NAME and SMTP_FROM_EMAIL (or the SMTP login).
  EMAIL_FROM: z.string().optional(),
  SMTP_FROM_NAME: z.string().optional(),
  SMTP_FROM_EMAIL: z.string().optional(),
  ADMIN_NOTIFY_EMAIL: z.string().optional(), // receives new-order and new-message alerts
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().default("587").transform((val) => parseInt(val, 10)),
  SMTP_SECURE: z.string().default("false").transform((val) => val === "true"),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // ssl (implicit TLS, port 465) | tls or starttls (port 587) | none. SMTP_SECURTIY is the misspelling found in a .env.
  SMTP_SECURITY: z.string().optional(),
  SMTP_SECURTIY: z.string().optional(),

  // Online payments (Cashfree). Without CASHFREE_APP_ID and CASHFREE_SECRET_KEY online payment is not offered at all;
  // Cash on Delivery keeps working. The secret key also signs Cashfree's webhooks, so it is never sent to the browser.
  CASHFREE_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  CASHFREE_APP_ID: z.string().optional(),
  CASHFREE_SECRET_KEY: z.string().optional(),
  CASHFREE_API_VERSION: z.string().default("2026-01-01"),
  // Public https address of THIS api, used as the webhook (notify) url. Leave empty on a local machine: Cashfree needs
  // https there, and the order status is then confirmed by the server-side check instead.
  PUBLIC_API_URL: z.string().optional(),
  // "true" (the default, as before): every order is also created with notify_url = PUBLIC_API_URL + the webhook path. Cashfree then
  // delivers each event to EVERY "NOTIFY_URL" entry of the dashboard (one per webhook version) on top of the dashboard endpoint, so
  // one event arrives several times (harmless: de-duplicated). Set "false" only after confirming in the Cashfree Logs that refund,
  // charges and settlement events also reach the dashboard endpoint without it.
  CASHFREE_ORDER_NOTIFY_URL: z.string().default("true").transform((val) => val === "true"),
  // Test hook for the automated tests: send Cashfree calls to a local fake instead. Ignored in production.
  CASHFREE_BASE_URL_OVERRIDE: z.string().optional(),

  // Vercel. BLOB_READ_WRITE_TOKEN (added by connecting a Vercel Blob store) makes uploads go to Blob storage instead of
  // the local disk, which does not persist there. CRON_SECRET protects the scheduled-job endpoints: Vercel sends it as
  // "Authorization: Bearer <CRON_SECRET>" on every cron call.
  BLOB_READ_WRITE_TOKEN: z.string().optional(),
  CRON_SECRET: z.string().optional(),
  SOCIAL_PUBLISHING_ENABLED: z.string().optional(),
  // Meta Conversions API (server-side Purchase). The token is created in Events Manager > the dataset > Settings.
  META_PIXEL_ID: z.string().optional(),
  META_CAPI_TOKEN: z.string().optional(),
  META_CAPI_TEST_CODE: z.string().optional(), // only while testing in Events Manager > Test events
  // Sale emails (marketing). They are sent by a background worker from a database queue, never inside a page request.
  // recipients claimed per batch
  EMAIL_CAMPAIGN_BATCH_SIZE: z.string().default("20").transform((val) => Math.max(0, parseInt(val, 10) || 0)),
  // pause between two sends (simple rate limit for the mail server)
  EMAIL_CAMPAIGN_SEND_DELAY_MS: z.string().default("200").transform((val) => Math.max(0, parseInt(val, 10) || 0)),
  // attempts per recipient before it is marked Failed
  EMAIL_CAMPAIGN_MAX_ATTEMPTS: z.string().default("5").transform((val) => Math.max(0, parseInt(val, 10) || 0)),
  // how long one worker run may keep sending before it hands over to the next run
  EMAIL_CAMPAIGN_WORKER_BUDGET_MS: z.string().default("60000").transform((val) => Math.max(0, parseInt(val, 10) || 0)),
  SOCIAL_TOKEN_KEY: z.string().optional(),
  // Instagram (existing names kept)
  INSTAGRAM_ACCOUNT_ID: z.string().optional(),
  INSTAGRAM_ACCESS_TOKEN: z.string().optional(),
  INSTAGRAM_VERIFY_TOKEN: z.string().optional(),
  // Meta Graph API version shared by the Instagram/Facebook adapters (e.g. "v23.0").
  META_GRAPH_API_VERSION: z.string().optional(),
  // Facebook
  FACEBOOK_PAGE_ID: z.string().optional(),
  FACEBOOK_PAGE_ACCESS_TOKEN: z.string().optional(),
  FACEBOOK_USER_ACCESS_TOKEN: z.string().optional(),
  // Pinterest
  PINTEREST_APP_ID: z.string().optional(),
  PINTEREST_APP_SECRET: z.string().optional(),
  // Simplest setup: a direct OAuth access token (scopes pins:write, boards:read). Used as-is when set.
  PINTEREST_ACCESS_TOKEN: z.string().optional(),
  // Optional refresh-token flow: when no access token is set, the backend mints one from
  // PINTEREST_APP_ID + PINTEREST_APP_SECRET + this refresh token.
  PINTEREST_REFRESH_TOKEN: z.string().optional(),
  // Target board to pin to.
  PINTEREST_BOARD_ID: z.string().optional(),
  // Optional: override the Pinterest API host (e.g. the sandbox) in non-production.
  PINTEREST_API_BASE: z.string().optional(),
  VERCEL: z.string().optional(), // set to "1" by Vercel itself

  // Delivery charges toggle (test mode for live 2-rupee transactions or promotional zero-shipping).
  // When ENABLE_DELIVERY_CHARGES=false or DELIVERY_CHARGES_ENABLED=false or DISABLE_DELIVERY_CHARGES=true,
  // delivery charges are completely disabled (0 rupees) and hidden across quote, checkout and payment.
  ENABLE_DELIVERY_CHARGES: z.string().optional(),
  DELIVERY_CHARGES_ENABLED: z.string().optional(),
  DISABLE_DELIVERY_CHARGES: z.string().optional(),
});

export function isDeliveryChargesEnabled(): boolean {
  if (process.env.DISABLE_DELIVERY_CHARGES === "true" || process.env.DISABLE_DELIVERY_CHARGES === "1") return false;
  if (process.env.ENABLE_DELIVERY_CHARGES === "false" || process.env.ENABLE_DELIVERY_CHARGES === "0") return false;
  if (process.env.DELIVERY_CHARGES_ENABLED === "false" || process.env.DELIVERY_CHARGES_ENABLED === "0") return false;
  return true;
}

const parsed = envSchema.parse(process.env);

if (parsed.NODE_ENV === "production" && parsed.CASHFREE_BASE_URL_OVERRIDE) {
  throw new Error("CASHFREE_BASE_URL_OVERRIDE must not be set when NODE_ENV is production");
}
if (parsed.NODE_ENV === "production" && parsed.CASHFREE_APP_ID && parsed.CASHFREE_ENV === "sandbox") {
  console.warn("[payments] CASHFREE_ENV is sandbox while NODE_ENV is production: no real money will move.");
}

// There is no built-in cookie secret in production: the server refuses to start without one.
if (parsed.NODE_ENV === "production" && !parsed.COOKIE_SECRET) {
  throw new Error("COOKIE_SECRET must be set when NODE_ENV is production");
}

if (parsed.SOCIAL_PUBLISHING_ENABLED === 'true' && parsed.NODE_ENV === 'production' && !parsed.SOCIAL_TOKEN_KEY) {
  throw new Error('SOCIAL_TOKEN_KEY must be set when SOCIAL_PUBLISHING_ENABLED is true in production');
}

export const env = {
  ...parsed,
  DELIVERY_CHARGES_ENABLED: isDeliveryChargesEnabled(),
  ON_VERCEL: Boolean(parsed.VERCEL),
  SOCIAL_PUBLISHING_ENABLED: parsed.SOCIAL_PUBLISHING_ENABLED === 'true',
  COOKIE_SECRET: parsed.COOKIE_SECRET || "development-only-cookie-secret-not-for-production",
};
