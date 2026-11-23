import { BRAND, button, escapeHtml, formatDate, heading, layout, note, paragraph, rupees, siteUrl, textLayout } from "../email/email.layout.js";
import type { RenderedEmail } from "../email/email.templates.js";
import { BRAND_IDENTITY } from "../../config/brand.js";

/**
 * The sale email: a personal note, the customer's own sale pieces (from favourites / bag) with the regular and sale
 * price, one call to action, and a working one-click unsubscribe. Every link goes through the click tracker; a 1x1
 * image records opens (approximate: some mail apps load images automatically, some never do).
 */

export interface SaleEmailProduct {
  title: string;
  slug: string;
  image: string | null;
  priceMinor: number;
  salePriceMinor: number;
}

export interface SaleEmailData {
  subject: string;
  preheader?: string | null;
  headline?: string | null;
  intro?: string | null;
  firstName?: string | null;
  saleName: string;
  endsAt: Date | string;
  source: "FAVOURITE" | "CART" | "BOTH";
  products: SaleEmailProduct[];
  /** Recipient token: used for the tracked links, the open pixel and unsubscribe. */
  token: string;
}

export const MAX_EMAIL_PRODUCTS = 6;

export const trackedUrl = (token: string, path: string) => siteUrl(`/api/v1/email/c/${token}?u=${encodeURIComponent(path)}`);
export const openPixelUrl = (token: string) => siteUrl(`/api/v1/email/o/${token}.gif`);
export const unsubscribePageUrl = (token: string) => siteUrl(`/email/unsubscribe?token=${token}`);
export const oneClickUnsubscribeUrl = (token: string) => siteUrl(`/api/v1/email/unsubscribe/${token}`);

const absoluteImage = (url: string | null) => {
  if (!url) return null;
  if (/^https:\/\//i.test(url)) return url;
  if (url.startsWith("/")) return siteUrl(url);
  return null;
};

const REASONS = {
  FAVOURITE: "A piece you saved to your favourites is now on sale.",
  CART: "A piece waiting in your bag is now on sale.",
  BOTH: "Pieces from your favourites and your bag are now on sale.",
} as const;

/** Plain paragraphs: a blank line starts a new one. Text only, never HTML. */
function introHtml(text: string) {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => paragraph(escapeHtml(p).replace(/\n/g, "<br>")))
    .join("");
}

function productRow(p: SaleEmailProduct, token: string) {
  const href = escapeHtml(trackedUrl(token, `/products/${p.slug}`));
  const image = absoluteImage(p.image);
  const imageCell = image
    ? `<td width="112" valign="top" style="padding:0 16px 0 0;"><a href="${href}"><img src="${escapeHtml(image)}" width="112" alt="${escapeHtml(p.title)}" style="display:block;width:112px;max-width:112px;height:auto;border-radius:8px;border:0;"></a></td>`
    : "";
  return `<tr><td style="padding:14px 0;border-bottom:1px solid ${BRAND.line};">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>${imageCell}
      <td valign="top" style="font-family:${BRAND.font};color:${BRAND.ink};">
        <a href="${href}" style="color:${BRAND.ink};text-decoration:none;font-size:15px;line-height:1.4;font-weight:600;">${escapeHtml(p.title)}</a>
        <p style="margin:8px 0 0;font-size:15px;line-height:1.4;">
          <span style="color:${BRAND.accent};font-weight:700;">${escapeHtml(rupees(p.salePriceMinor))}</span>
          <span style="color:${BRAND.muted};text-decoration:line-through;margin-left:8px;font-size:13px;">${escapeHtml(rupees(p.priceMinor))}</span>
        </p>
        <p style="margin:10px 0 0;font-size:13px;"><a href="${href}" style="color:${BRAND.ink};text-decoration:underline;">View this piece</a></p>
      </td></tr></table>
  </td></tr>`;
}

export function saleCampaignEmail(d: SaleEmailData): RenderedEmail {
  const products = d.products.slice(0, MAX_EMAIL_PRODUCTS);
  const greeting = d.firstName ? `Hello ${d.firstName},` : "Hello,";
  const headline = d.headline?.trim() || d.saleName;
  const ends = formatDate(d.endsAt);
  const unsubscribeUrl = unsubscribePageUrl(d.token);
  const shopPath = products.length === 1 ? `/products/${products[0].slug}` : "/account/wishlist";
  const cta = trackedUrl(d.token, products.length === 1 ? shopPath : "/collections");

  const body =
    heading(escapeHtml(headline)) +
    paragraph(escapeHtml(greeting)) +
    paragraph(escapeHtml(REASONS[d.source])) +
    (d.intro?.trim() ? introHtml(d.intro) : "") +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 4px;">${products.map((p) => productRow(p, d.token)).join("")}</table>` +
    button(products.length === 1 ? "Shop the sale price" : "Shop the sale", cta) +
    note(`Sale prices end ${escapeHtml(ends)}, while each piece remains available. Made to order in Jaipur.`) +
    `<img src="${escapeHtml(openPixelUrl(d.token))}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;">`;

  const text = textLayout(
    [
      headline,
      "",
      greeting,
      REASONS[d.source],
      ...(d.intro?.trim() ? ["", d.intro.trim()] : []),
      "",
      ...products.flatMap((p) => [`${p.title}: ${rupees(p.salePriceMinor)} (was ${rupees(p.priceMinor)})`, trackedUrl(d.token, `/products/${p.slug}`), ""]),
      `Sale prices end ${ends}.`,
      `${BRAND_IDENTITY.name}: ${siteUrl("/")}`,
    ],
    unsubscribeUrl
  );

  return {
    subject: d.subject,
    html: layout({ preheader: d.preheader?.trim() || REASONS[d.source], body, unsubscribeUrl }),
    text,
    headers: {
      // RFC 8058 one-click unsubscribe (required by Gmail and Yahoo for marketing mail)
      "List-Unsubscribe": `<${oneClickUnsubscribeUrl(d.token)}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export function sampleSaleCampaignEmail(): RenderedEmail {
  return saleCampaignEmail({
    subject: "Your favourite is on sale",
    preheader: "20% off for a few days only.",
    headline: "The Festive Sale is here",
    intro: "For a few days only, selected hand-embroidered pieces are 20% off.",
    firstName: "Asha",
    saleName: "Festive Sale",
    endsAt: new Date(Date.now() + 5 * 86_400_000),
    source: "FAVOURITE",
    token: "0".repeat(64),
    products: [
      { title: "Maroon Velvet Embroidered Jacket", slug: "maroon-velvet-embroidered-jacket", image: null, priceMinor: 1149900, salePriceMinor: 919900 },
      { title: "Ivory Handwork Kimono", slug: "ivory-handwork-kimono", image: null, priceMinor: 1049900, salePriceMinor: 839900 },
    ],
  });
}
