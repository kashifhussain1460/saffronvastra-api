/**
 * GST on the clothing Saffron Vastra sells, in one place.
 *
 * Rates in force from 22 Sep 2025 (56th GST Council; Notification 9/2025-Central Tax (Rate)) for articles of apparel
 * and clothing accessories, HSN chapters 61 (knitted) and 62 (not knitted):
 *   - 5%  when the value of supply of the piece is ₹2,500 or less
 *   - 18% when it is above ₹2,500
 * The value of supply is the transaction value before GST (CGST Act s.15). A discount given at the time of sale and
 * shown on the invoice, such as a promo code at checkout, is deducted first (s.15(3)(a)), so a coupon can move a piece
 * into the 5% slab. The slab is decided per piece, not per bill.
 *
 * Money is integer paise throughout.
 *
 * Used by checkout (orders.service.ts calculateQuote, through orderLinesGst). Saffron Vastra is GST-registered (GSTIN 08BBXPN4854Q1ZD); shop prices are before GST and GST
 * is added at checkout.
 */

export const APPAREL_GST_THRESHOLD_MINOR = 250_000; // ₹2,500 per piece, before GST
export const APPAREL_GST_LOW_RATE_PERCENT = 5;
export const APPAREL_GST_HIGH_RATE_PERCENT = 18;

/**
 * How shop prices relate to GST:
 * - "exclusive":    the shop price is before GST and GST is added at checkout (what checkout does today).
 * - "inclusive":    the shop price already includes GST.
 * - "unregistered": the business is not GST-registered and must not collect GST at all.
 */
export type GstMode = "exclusive" | "inclusive" | "unregistered";

export const GST_MODES: readonly GstMode[] = ["exclusive", "inclusive", "unregistered"];

/** The two-digit HSN chapter, or null when fewer than four digits are given. */
export function hsnChapter(hsn: string | null | undefined): string | null {
  const digits = String(hsn ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(0, 2) : null;
}

/** True for HSN codes covered by the apparel rule above (chapters 61 and 62). */
export function isApparelHsn(hsn: string | null | undefined): boolean {
  const chapter = hsnChapter(hsn);
  return chapter === "61" || chapter === "62";
}

/** GST rate, in whole percent, for one piece of clothing whose value before GST is `taxableValuePerPieceMinor`. */
export function apparelGstRatePercent(taxableValuePerPieceMinor: number): number {
  return taxableValuePerPieceMinor <= APPAREL_GST_THRESHOLD_MINOR ? APPAREL_GST_LOW_RATE_PERCENT : APPAREL_GST_HIGH_RATE_PERCENT;
}

export interface GstSplit {
  /** Value of supply before GST (per piece). */
  taxableMinor: number;
  /** GST on that piece. */
  gstMinor: number;
  /** What the customer pays for that piece including GST. */
  grossMinor: number;
  ratePercent: number;
  /**
   * Only for prices that include GST: true when the price fits neither slab. A GST-inclusive piece price above
   * ₹2,625 and up to ₹2,950 gives a value above ₹2,500 at 5% but ₹2,500 or less at 18%. It is then treated as 18%
   * (the higher tax, so profit is never overstated) and should be checked with the accountant.
   */
  ambiguous: boolean;
}

/** GST added on top of a per-piece value that is before GST. */
export function gstOnTop(taxablePerPieceMinor: number): GstSplit {
  const ratePercent = apparelGstRatePercent(taxablePerPieceMinor);
  const gstMinor = Math.round((taxablePerPieceMinor * ratePercent) / 100);
  return { taxableMinor: taxablePerPieceMinor, gstMinor, grossMinor: taxablePerPieceMinor + gstMinor, ratePercent, ambiguous: false };
}

/** The GST inside a per-piece price that already includes GST. */
export function gstIncluded(grossPerPieceMinor: number): GstSplit {
  const T = APPAREL_GST_THRESHOLD_MINOR;
  const low = APPAREL_GST_LOW_RATE_PERCENT;
  const high = APPAREL_GST_HIGH_RATE_PERCENT;
  // Integer comparisons: gross / (1 + rate) <= T  <=>  gross * 100 <= T * (100 + rate)
  const fitsLow = grossPerPieceMinor * 100 <= T * (100 + low);
  const fitsHigh = grossPerPieceMinor * 100 > T * (100 + high);
  const ratePercent = fitsLow ? low : high;
  const taxableMinor = Math.round((grossPerPieceMinor * 100) / (100 + ratePercent));
  return {
    taxableMinor,
    gstMinor: grossPerPieceMinor - taxableMinor,
    grossMinor: grossPerPieceMinor,
    ratePercent,
    ambiguous: !fitsLow && !fitsHigh,
  };
}

export interface GstOrderLine {
  /** Line value before GST and before the promo-code discount (unit price x quantity). */
  lineTotalMinor: number;
  quantity: number;
  /** True when the promo-code discount was worked out on this line. */
  discounted: boolean;
}

export interface GstLineResult {
  /** This line's share of the promo-code discount. */
  discountMinor: number;
  /** Value of supply of the line: line total minus its discount share. */
  taxableMinor: number;
  ratePercent: number;
  gstMinor: number;
}

/**
 * GST added on top of each line of an order. The promo-code discount is an invoice discount, so it is shared over the
 * lines it was worked out on, in proportion to their value (the last of them takes the rounding remainder, so the
 * shares add up to the discount exactly), and GST is on what is left. The slab is decided per piece: the line's value
 * after its discount share, divided by its quantity.
 */
export function orderLinesGst(lines: GstOrderLine[], discountMinor: number): GstLineResult[] {
  const eligible = lines.map((_, i) => i).filter((i) => lines[i].discounted && lines[i].lineTotalMinor > 0);
  const base = eligible.reduce((sum, i) => sum + lines[i].lineTotalMinor, 0);
  const discount = Math.max(0, Math.min(Math.round(discountMinor), base));
  const shares = lines.map(() => 0);
  let given = 0;
  eligible.forEach((i, k) => {
    const share = k === eligible.length - 1 ? discount - given : Math.floor((discount * lines[i].lineTotalMinor) / base);
    shares[i] = share;
    given += share;
  });
  return lines.map((line, i) => {
    const taxableMinor = line.lineTotalMinor - shares[i];
    const pieces = Math.max(1, line.quantity);
    // per piece <= ₹2,500  <=>  line <= ₹2,500 x pieces (no rounding of the per-piece value)
    const ratePercent = taxableMinor <= APPAREL_GST_THRESHOLD_MINOR * pieces ? APPAREL_GST_LOW_RATE_PERCENT : APPAREL_GST_HIGH_RATE_PERCENT;
    return { discountMinor: shares[i], taxableMinor, ratePercent, gstMinor: Math.round((taxableMinor * ratePercent) / 100) };
  });
}

/** GST for one piece sold at `pricePerPieceMinor` (after any invoice discount), under the given mode. */
export function gstForPiece(pricePerPieceMinor: number, mode: GstMode): GstSplit {
  if (mode === "unregistered") {
    return { taxableMinor: pricePerPieceMinor, gstMinor: 0, grossMinor: pricePerPieceMinor, ratePercent: 0, ambiguous: false };
  }
  return mode === "inclusive" ? gstIncluded(pricePerPieceMinor) : gstOnTop(pricePerPieceMinor);
}
