import { Router, Response } from "express";
import { z } from "zod";
import { prisma } from "../../database/prisma.js";
import { requireAuth, type AuthenticatedRequest } from "../../common/auth.middleware.js";

/**
 * A signed-in customer's favourites, kept on the server so they follow the customer between devices and so a sale on
 * a favourited piece can be announced to customers who agreed to marketing email. Guests keep favourites in the
 * browser only. Mounted at /api/v1/me/wishlist.
 */
export const myWishlistRouter = Router();
myWishlistRouter.use(requireAuth);

const MAX_ITEMS = 200;
const productIds = z.array(z.string().uuid()).max(MAX_ITEMS, `At most ${MAX_ITEMS} favourites`);

async function wishlistFor(userId: string) {
  const existing = await prisma.wishlist.findFirst({ where: { userId }, orderBy: { createdAt: "asc" } });
  return existing ?? prisma.wishlist.create({ data: { userId } });
}

async function currentIds(wishlistId: string) {
  const items = await prisma.wishlistItem.findMany({
    where: { wishlistId, product: { deletedAt: null } },
    orderBy: { createdAt: "asc" },
    select: { productId: true },
  });
  return Array.from(new Set(items.map((i) => i.productId)));
}

/** Only products that exist (and are not deleted) are stored; unknown ids are ignored. */
async function existingProductIds(ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await prisma.product.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  return rows.map((r) => r.id);
}

myWishlistRouter.get("/", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const wishlist = await wishlistFor(req.user!.id);
    return res.json({ status: "success", data: { productIds: await currentIds(wishlist.id) } });
  } catch (error: any) {
    console.error("[wishlist] load failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your favourites could not be loaded." });
  }
});

// Merge: adds the given ids (e.g. favourites saved in this browser before signing in) and returns the full list.
myWishlistRouter.post("/merge", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = productIds.safeParse(req.body?.productIds ?? []);
  if (!parsed.success) return res.status(400).json({ status: "error", message: parsed.error.issues[0]?.message || "Invalid favourites" });
  try {
    const wishlist = await wishlistFor(req.user!.id);
    const have = new Set(await currentIds(wishlist.id));
    const toAdd = (await existingProductIds(parsed.data)).filter((id) => !have.has(id)).slice(0, Math.max(0, MAX_ITEMS - have.size));
    if (toAdd.length) await prisma.wishlistItem.createMany({ data: toAdd.map((productId) => ({ wishlistId: wishlist.id, productId })) });
    return res.json({ status: "success", data: { productIds: await currentIds(wishlist.id) } });
  } catch (error: any) {
    console.error("[wishlist] merge failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your favourites could not be saved." });
  }
});

myWishlistRouter.put("/:productId", async (req: AuthenticatedRequest, res: Response) => {
  const id = z.string().uuid().safeParse(req.params.productId);
  if (!id.success) return res.status(404).json({ status: "error", message: "Product not found" });
  try {
    const [exists] = await existingProductIds([id.data]);
    if (!exists) return res.status(404).json({ status: "error", message: "Product not found" });
    const wishlist = await wishlistFor(req.user!.id);
    const have = await currentIds(wishlist.id);
    if (!have.includes(id.data)) {
      if (have.length >= MAX_ITEMS) return res.status(400).json({ status: "error", message: `At most ${MAX_ITEMS} favourites` });
      await prisma.wishlistItem.create({ data: { wishlistId: wishlist.id, productId: id.data } });
    }
    return res.json({ status: "success", data: { productIds: await currentIds(wishlist.id) } });
  } catch (error: any) {
    console.error("[wishlist] add failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your favourite could not be saved." });
  }
});

myWishlistRouter.delete("/:productId", async (req: AuthenticatedRequest, res: Response) => {
  const id = z.string().uuid().safeParse(req.params.productId);
  if (!id.success) return res.status(404).json({ status: "error", message: "Product not found" });
  try {
    const wishlist = await wishlistFor(req.user!.id);
    await prisma.wishlistItem.deleteMany({ where: { wishlistId: wishlist.id, productId: id.data } });
    return res.json({ status: "success", data: { productIds: await currentIds(wishlist.id) } });
  } catch (error: any) {
    console.error("[wishlist] remove failed:", error?.message);
    return res.status(500).json({ status: "error", message: "Your favourite could not be removed." });
  }
});
