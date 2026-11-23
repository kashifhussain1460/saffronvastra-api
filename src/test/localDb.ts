import { env } from "../config/env.js"; // loads .env into process.env first
import { resolveRuntimeDatabaseUrl } from "../database/prisma.js";

/**
 * Database tests write rows. Import this first in every *.dbtest.ts of the sales / email module: it stops the run
 * unless every configured database address points at this machine, so a test can never touch a shared or
 * production database by mistake (the backend .env points at production).
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function hostOf(url: string) {
  try {
    return new URL(url.replace(/^prisma\+/, "")).hostname;
  } catch {
    return "";
  }
}

// Exactly the addresses the code uses: the runtime one (APP_PRISMA_DATABASE_URL, else APP_DATABASE_URL) and the
// migrations one (APP_DATABASE_URL).
const urls = [env.APP_DATABASE_URL, process.env.APP_PRISMA_DATABASE_URL, resolveRuntimeDatabaseUrl(process.env)]
  .map((u) => (u || "").trim())
  .filter(Boolean);
const remote = urls.map(hostOf).filter((h) => !LOCAL_HOSTS.has(h));
if (urls.length === 0 || remote.length > 0) {
  throw new Error(
    `Refusing to run database tests against ${remote.join(", ") || "an unknown host"}. ` +
      "Set APP_DATABASE_URL and APP_PRISMA_DATABASE_URL to a local test database (see docs/sales-email-marketing.md)."
  );
}

export const LOCAL_TEST_DATABASE = true;
