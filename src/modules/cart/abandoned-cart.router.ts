import { Router, Response } from "express";
import { AuthenticatedRequest, requireAdmin } from "../../common/auth.middleware.js";
import { getAbandonedCarts, sendCartRecoveryEmail } from "./abandoned-cart.service.js";

export const abandonedCartRouter = Router();

abandonedCartRouter.use(requireAdmin);

/**
 * GET /api/v1/admin/abandoned-carts
 * Returns ACTIVE carts with items that have been idle for >= minIdleHours (default 2).
 */
abandonedCartRouter.get("/", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const raw = Number(req.query.minIdleHours);
    const minIdleHours = Number.isFinite(raw) && raw >= 1 ? raw : 2;
    const carts = await getAbandonedCarts(minIdleHours);
    res.status(200).json({ status: "success", data: carts, total: carts.length });
  } catch (err: any) {
    console.error("[abandoned-carts] list error", err);
    res.status(500).json({ status: "error", message: err.message ?? "Internal error" });
  }
});

/**
 * POST /api/v1/admin/abandoned-carts/:cartId/recover
 * Sends a cart recovery email. Optionally auto-generates a coupon.
 * Body: { discountPercent?: number; existingCouponCode?: string; sendCoupon?: boolean }
 */
abandonedCartRouter.post("/:cartId/recover", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const cartId = String(req.params.cartId);
    const { discountPercent, existingCouponCode, sendCoupon = true } = req.body ?? {};

    const result = await sendCartRecoveryEmail(cartId, {
      sendCoupon: !!sendCoupon,
      discountPercent: typeof discountPercent === "number" ? discountPercent : undefined,
      existingCouponCode: typeof existingCouponCode === "string" ? existingCouponCode : undefined,
    });

    if (!result.success) {
      return res.status(400).json({ status: "error", message: result.error });
    }

    res.status(200).json({ status: "success", data: result });
  } catch (err: any) {
    console.error("[abandoned-carts] recover error", err);
    res.status(500).json({ status: "error", message: err.message ?? "Internal error" });
  }
});
