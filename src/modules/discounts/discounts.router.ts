import { Router, Request, Response } from "express";
import { ZodError, z } from "zod";
import { prisma } from "../../database/prisma.js";
import { requireAdmin, type AuthenticatedRequest } from "../../common/auth.middleware.js";
import { createCampaignSchema, updateCampaignSchema } from "./discounts.schema.js";
import {
  changeDiscountCampaignStatus,
  createDiscountCampaign,
  deleteDiscountCampaign,
  getDiscountCampaign,
  listDiscountCampaigns,
  previewDiscount,
  updateDiscountCampaign,
} from "./discounts.service.js";

/** Admin: sales (discount campaigns). Mounted at /api/v1/admin/discounts behind requireAdmin + the audit trail. */
export const adminDiscountsRouter = Router();
adminDiscountsRouter.use(requireAdmin);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idParam = (req: Request) => String(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
const actorId = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;

export function sendError(res: Response, error: any, context: string) {
  if (error instanceof ZodError) {
    return res.status(400).json({
      status: "error",
      message: error.issues[0]?.message || "Please check the form and try again.",
      errors: error.flatten().fieldErrors,
    });
  }
  if (error?.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({
      status: "error",
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.errors ? { errors: error.errors } : {}),
    });
  }
  console.error(`[discounts] ${context} failed:`, error?.message);
  return res.status(500).json({ status: "error", message: "Something went wrong. Please try again." });
}

function requireUuid(req: Request, res: Response): string | null {
  const id = idParam(req);
  if (!UUID.test(id)) {
    res.status(404).json({ status: "error", message: "Sale not found" });
    return null;
  }
  return id;
}

adminDiscountsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const result = await listDiscountCampaigns({
      state: typeof req.query.state === "string" ? req.query.state : undefined,
      q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 20,
    });
    return res.json({ status: "success", data: result.items, pagination: result.pagination });
  } catch (error) {
    return sendError(res, error, "list");
  }
});

// Product picker: published and draft products (not deleted), with the sale each one is in right now, if any.
adminDiscountsRouter.get("/products", async (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    const products = await prisma.product.findMany({
      where: {
        deletedAt: null,
        status: { in: ["Active", "Draft"] },
        ...(q ? { OR: [{ title: { contains: q, mode: "insensitive" } }, { slug: { contains: q, mode: "insensitive" } }] } : {}),
      },
      orderBy: [{ status: "asc" }, { displayOrder: "asc" }, { createdAt: "desc" }],
      take: 200,
      select: {
        id: true,
        title: true,
        slug: true,
        status: true,
        basePriceMinor: true,
        images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true } },
        category: { select: { name: true } },
        discountCampaignProducts: {
          where: { campaign: { status: { in: ["Active", "Paused"] }, endsAt: { gt: new Date() } } },
          select: { campaign: { select: { id: true, name: true } } },
        },
      },
    });
    return res.json({
      status: "success",
      data: products.map((p) => ({
        id: p.id,
        title: p.title,
        slug: p.slug,
        status: p.status,
        price: p.basePriceMinor / 100,
        image: p.images[0]?.url || null,
        category: p.category?.name || null,
        sales: p.discountCampaignProducts.map((d) => d.campaign),
      })),
    });
  } catch (error) {
    return sendError(res, error, "product picker");
  }
});

const previewSchema = z.object({ campaignId: z.string().uuid().nullable().optional() });

adminDiscountsRouter.post("/preview", async (req: Request, res: Response) => {
  try {
    const input = createCampaignSchema.parse(req.body);
    const { campaignId } = previewSchema.parse({ campaignId: req.body?.campaignId ?? null });
    return res.json({ status: "success", data: await previewDiscount(input, campaignId ?? null) });
  } catch (error) {
    return sendError(res, error, "preview");
  }
});

adminDiscountsRouter.post("/", async (req: Request, res: Response) => {
  try {
    const input = createCampaignSchema.parse(req.body);
    const created = await createDiscountCampaign(input, actorId(req));
    return res.status(201).json({ status: "success", message: "Sale saved as a draft.", data: created });
  } catch (error) {
    return sendError(res, error, "create");
  }
});

adminDiscountsRouter.get("/:id", async (req: Request, res: Response) => {
  const id = requireUuid(req, res);
  if (!id) return;
  try {
    return res.json({ status: "success", data: await getDiscountCampaign(id) });
  } catch (error) {
    return sendError(res, error, "detail");
  }
});

adminDiscountsRouter.put("/:id", async (req: Request, res: Response) => {
  const id = requireUuid(req, res);
  if (!id) return;
  try {
    const input = updateCampaignSchema.parse(req.body);
    const updated = await updateDiscountCampaign(id, input, actorId(req));
    return res.json({ status: "success", message: "Sale updated.", data: updated });
  } catch (error) {
    return sendError(res, error, "update");
  }
});

const versionSchema = z.object({ version: z.coerce.number().int("Version must be a whole number") });
const MESSAGES = { activate: "Sale switched on.", pause: "Sale paused.", end: "Sale ended." } as const;

for (const action of ["activate", "pause", "end"] as const) {
  adminDiscountsRouter.post(`/:id/${action}`, async (req: Request, res: Response) => {
    const id = requireUuid(req, res);
    if (!id) return;
    try {
      const { version } = versionSchema.parse(req.body ?? {});
      const updated = await changeDiscountCampaignStatus(id, action, version, actorId(req));
      return res.json({ status: "success", message: MESSAGES[action], data: updated });
    } catch (error) {
      return sendError(res, error, action);
    }
  });
}

adminDiscountsRouter.delete("/:id", async (req: Request, res: Response) => {
  const id = requireUuid(req, res);
  if (!id) return;
  try {
    return res.json({ status: "success", message: "Draft sale deleted.", data: await deleteDiscountCampaign(id) });
  } catch (error) {
    return sendError(res, error, "delete");
  }
});
