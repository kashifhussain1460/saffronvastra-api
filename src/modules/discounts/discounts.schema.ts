import { z } from "zod";

/**
 * Admin input for a sale. Money is entered in whole rupees and stored in paise; a percentage is a whole number.
 * The same rules are enforced again by CHECK constraints in the database.
 */

export const MAX_CAMPAIGN_DAYS = 366;
export const MAX_CAMPAIGN_PRODUCTS = 500;
export const MAX_PERCENT = 90;
export const MAX_FIXED_RUPEES = 500_000;

const text = (label: string, min: number, max: number) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` })
    .trim()
    .min(min, min === 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
    .max(max, `${label} must be ${max} characters or fewer`);

const optionalText = (label: string, max: number) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : v))
    .refine((v) => v == null || v.length <= max, `${label} must be ${max} characters or fewer`)
    .transform((v) => (v ? v : null));

const date = (label: string) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} is required` })
    .trim()
    .min(1, `${label} is required`)
    .transform((v, ctx) => {
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} is not a valid date` });
        return z.NEVER;
      }
      return d;
    });

const wholeNumber = (label: string) =>
  z.coerce
    .number({ invalid_type_error: `${label} must be a number` })
    .refine((n) => Number.isFinite(n), `${label} must be a number`)
    .refine((n) => Number.isInteger(n), `${label} must be a whole number`);

const campaignShape = z.object({
  name: text("Name", 3, 120),
  description: optionalText("Description", 500),
  badgeText: optionalText("Badge text", 24),
  discountType: z.enum(["PERCENTAGE", "FIXED_AMOUNT"], { errorMap: () => ({ message: "Choose percentage or fixed amount" }) }),
  value: wholeNumber("Discount"),
  maxDiscount: z
    .union([z.null(), z.literal(""), wholeNumber("Maximum discount")])
    .optional()
    .transform((v) => (v === "" || v === undefined ? null : v)),
  startsAt: date("Start"),
  endsAt: date("End"),
  allowCouponStacking: z.boolean().optional().default(false),
  productIds: z
    .array(z.string().uuid("Unknown product"), { required_error: "Choose at least one product", invalid_type_error: "Choose at least one product" })
    .min(1, "Choose at least one product")
    .max(MAX_CAMPAIGN_PRODUCTS, `A sale can include up to ${MAX_CAMPAIGN_PRODUCTS} products`),
});

function campaignRules<T extends z.infer<typeof campaignShape>>(v: T, ctx: z.RefinementCtx) {
  if (v.discountType === "PERCENTAGE") {
    if (v.value < 1 || v.value > MAX_PERCENT) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: `A percentage discount must be between 1 and ${MAX_PERCENT}` });
    }
    if (v.maxDiscount != null && (v.maxDiscount < 1 || v.maxDiscount > MAX_FIXED_RUPEES)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["maxDiscount"], message: "The maximum discount must be at least ₹1" });
    }
  } else {
    if (v.value < 1 || v.value > MAX_FIXED_RUPEES) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "The fixed discount must be at least ₹1" });
    }
    if (v.maxDiscount != null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["maxDiscount"], message: "A maximum applies to percentage discounts only" });
    }
  }
  // A field that already failed (e.g. an unreadable date) is reported on its own; the cross-field rules skip it.
  if (!(v.startsAt instanceof Date) || !(v.endsAt instanceof Date)) {
    // nothing to compare
  } else if (v.endsAt.getTime() <= v.startsAt.getTime()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsAt"], message: "The end must be after the start" });
  } else if (v.endsAt.getTime() - v.startsAt.getTime() > MAX_CAMPAIGN_DAYS * 86_400_000) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsAt"], message: `A sale can run for at most ${MAX_CAMPAIGN_DAYS} days` });
  }
  if (new Set(v.productIds).size !== v.productIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["productIds"], message: "A product is listed twice" });
  }
}

export const createCampaignSchema = campaignShape.superRefine(campaignRules);
export const updateCampaignSchema = campaignShape.extend({ version: wholeNumber("Version") }).superRefine(campaignRules);
export const statusActionSchema = z.object({
  action: z.enum(["activate", "pause", "end"], { errorMap: () => ({ message: "Unknown action" }) }),
  version: wholeNumber("Version"),
});

export type CampaignInput = z.infer<typeof createCampaignSchema>;

/** Converts the admin input (rupees) into the stored form (paise). */
export function toStoredDiscount(input: Pick<CampaignInput, "discountType" | "value" | "maxDiscount">) {
  return {
    discountType: input.discountType,
    discountValue: input.discountType === "PERCENTAGE" ? input.value : input.value * 100,
    maxDiscountMinor: input.discountType === "PERCENTAGE" && input.maxDiscount != null ? input.maxDiscount * 100 : null,
  };
}
