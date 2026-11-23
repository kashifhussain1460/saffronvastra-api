import { randomBytes } from "node:crypto";
import { prisma } from "../database/prisma.js";
import { hashToken } from "../common/crypto.utils.js";

/** Small factories for database tests. Every row gets a unique suffix, so tests can run again on the same database. */

export const uniq = () => randomBytes(4).toString("hex");

export async function createProduct(opts: { priceMinor?: number; title?: string; variants?: Array<{ size: string; priceOverrideMinor?: number | null }> } = {}) {
  const id = uniq();
  const title = opts.title ?? `Test Jacket ${id}`;
  const variants = opts.variants ?? [{ size: "M" }, { size: "L" }];
  return prisma.product.create({
    data: {
      slug: `test-jacket-${id}`,
      title,
      description: "Hand embroidered test jacket.",
      basePriceMinor: opts.priceMinor ?? 1000000,
      status: "Active",
      images: { create: [{ url: `/images/test/${id}.jpg`, altText: title, isCover: true, sortOrder: 0 }] },
      variants: {
        create: variants.map((v, i) => ({
          sku: `TST-${id}-${i}`,
          size: v.size,
          colourName: "Maroon",
          colourHex: "#6B1F1F",
          priceOverrideMinor: v.priceOverrideMinor ?? null,
        })),
      },
    },
    include: { variants: true },
  });
}

let customerRole: string | null = null;
let adminRole: string | null = null;
async function roleId(code: "CUSTOMER" | "ADMIN") {
  if (code === "CUSTOMER" && customerRole) return customerRole;
  if (code === "ADMIN" && adminRole) return adminRole;
  const role = await prisma.role.upsert({ where: { code }, create: { code }, update: {} });
  if (code === "CUSTOMER") customerRole = role.id;
  else adminRole = role.id;
  return role.id;
}

export async function createCustomer(opts: {
  name?: string;
  verified?: boolean;
  marketing?: boolean;
  newsletter?: boolean;
  suppressed?: boolean;
  admin?: boolean;
  status?: string;
} = {}) {
  const id = uniq();
  // reserved .test domain: the mail service records these messages and never hands them to a mail server
  const email = `customer-${id}@example.test`;
  const user = await prisma.user.create({
    data: {
      email,
      status: opts.status ?? "ACTIVE",
      emailVerifiedAt: opts.verified === false ? null : new Date(),
      profile: { create: { displayName: opts.name ?? `Asha ${id}` } },
      userRoles: { create: [{ roleId: await roleId(opts.admin ? "ADMIN" : "CUSTOMER") }] },
      ...(opts.marketing !== undefined ? { notificationPref: { create: { emailMarketing: opts.marketing } } } : {}),
    },
  });
  if (opts.newsletter) {
    await prisma.newsletterSubscriber.create({ data: { email, status: "Subscribed", unsubscribeToken: randomBytes(16).toString("hex") } });
  }
  if (opts.suppressed) await prisma.emailSuppression.create({ data: { email, reason: "Unsubscribed", source: "test" } });
  return user;
}

export async function addToWishlist(userId: string, productId: string) {
  const wishlist = (await prisma.wishlist.findFirst({ where: { userId } })) ?? (await prisma.wishlist.create({ data: { userId } }));
  return prisma.wishlistItem.create({ data: { wishlistId: wishlist.id, productId } });
}

export async function addToCart(userId: string, variantId: string, quantity = 1) {
  const cart = (await prisma.cart.findFirst({ where: { userId, status: "ACTIVE" } })) ?? (await prisma.cart.create({ data: { userId } }));
  return prisma.cartItem.create({ data: { cartId: cart.id, variantId, quantity, unitPriceSnapshotMinor: 0 } });
}

/** A signed-in session for API tests: returns the raw token to send as "Authorization: Bearer <token>". */
export async function sessionFor(userId: string) {
  const token = randomBytes(32).toString("hex");
  await prisma.authSession.create({ data: { userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000) } });
  return token;
}

export const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000);

export const SHIPPING_ADDRESS = {
  fullName: "Asha Verma",
  phone: "9876543210",
  street: "12 MI Road",
  apartment: null,
  city: "Jaipur",
  state: "Rajasthan",
  pincode: "302001",
  country: "India",
  email: "asha@example.test",
};
