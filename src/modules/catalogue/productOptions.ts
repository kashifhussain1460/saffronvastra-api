/**
 * Products sold in versions, for example "Embroidery": High / Medium / Low.
 *
 * A product with an `optionLabel` keeps one variant per version and size; the version is stored in the variant's
 * `colourName` (colour variants are switched off on the storefront, so that slot is free), and every cart, order,
 * exchange and email that already carries the colour carries the version with no change. A photo can be tagged with
 * the version it shows (`ProductImage.optionValue`); untagged photos belong to every version.
 * Products without an `optionLabel` behave exactly as before.
 */

/** Longest name for the choice ("Embroidery") and for one version ("High Embroidery"). */
export const OPTION_LABEL_MAX = 40;
export const OPTION_VALUE_MAX = 60;

type ImageLike = { url: string; isCover?: boolean | null; optionValue?: string | null };

/**
 * The photo to show for one variant on a cart or order line: the first photo tagged with its version, else the cover,
 * else the first photo, else the placeholder.
 */
export function variantImageUrl(
  product: { optionLabel?: string | null; images?: ImageLike[] | null } | null | undefined,
  variant: { colourName?: string | null } | null | undefined,
  placeholder: string
): string {
  const images = product?.images ?? [];
  if (product?.optionLabel && variant?.colourName) {
    const tagged = images.find((img) => img.optionValue === variant.colourName);
    if (tagged) return tagged.url;
  }
  return images.find((img) => img.isCover)?.url || images[0]?.url || placeholder;
}

/** The option label as stored: trimmed, at most 40 characters, empty = null (an ordinary product). */
export function normalizeOptionLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw Object.assign(new Error("The option name must be text"), { statusCode: 400 });
  const label = value.trim();
  if (!label) return null;
  if (label.length > OPTION_LABEL_MAX) {
    throw Object.assign(new Error(`The option name must be ${OPTION_LABEL_MAX} characters or fewer`), { statusCode: 400 });
  }
  return label;
}
