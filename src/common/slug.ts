// URL slugs made from names and titles (new products, categories and journal stories; the Etsy import).
// The admin form builds the same slug in the browser (Website/lib/slug.ts); keep the two in step.
// Existing slugs are never rewritten: they are live URLs.
export const SLUG_MAX_LENGTH = 75;

const hyphenate = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Lower-case, hyphenated slug of at most `max` characters, cut at a word boundary so it never ends mid-word
// (Etsy-length titles used to give 120-character slugs ending in "…statement-laye").
export function slugFromText(text: string, max = SLUG_MAX_LENGTH): string {
  const full = hyphenate(text);
  if (full.length <= max) return full;
  const head = full.slice(0, max + 1);
  const lastBreak = head.lastIndexOf("-");
  return (lastBreak > 0 ? head.slice(0, lastBreak) : full.slice(0, max)).replace(/-+$/g, "");
}

// The slug the Etsy import made before slugs were shortened (first 120 characters). Only used to recognise products
// imported back then as duplicates when the same CSV row is imported again.
export function legacySlugFromText(text: string): string {
  return hyphenate(text).slice(0, 120);
}
