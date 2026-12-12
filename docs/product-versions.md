# Product versions (for example embroidery level)

Some pieces are made in versions: the same jacket with High, Medium or Low embroidery. Each version comes in the
usual sizes, can have its own price and has its own photographs.

## In the admin

Products > edit a product > step 3 "Variants":

1. Tick **This piece comes in versions**. A product that only had the default colour starts with High, Medium and
   Low Embroidery.
2. **What the choice is called**: shown on the product page above the versions ("Embroidery: High Embroidery").
3. **Versions**: one row per version, with an optional price. An empty price uses the base price. Shop lists and
   cards show the base price, so set the base price to the cheapest version.
4. Tick the sizes as usual: every version gets every ticked size.

Step 4 "Images": under each photo, choose the version it shows. "All versions" photos appear for every version; a
version's own photos come first on its product page and on cart and order lines.

Unticking the box turns the product back into a size-only product (its versions are kept as inactive variants, so
earlier orders and carts are unaffected).

## What the shopper sees

The product page shows the versions first. It opens on the version whose name contains "Medium" (for example "Medium Embroidery"); a product without a Medium version opens on its first version that can be ordered. Choosing a version changes the photos,
the sizes on offer and the price (sales included). The quick view works the same way. Cart, checkout, order
confirmation, the account order page and the admin order page show the line as "Size M / Embroidery: High
Embroidery". Emails show "Size M · High Embroidery". Exchanges keep the version and change only the size.

## How it is stored

- `products.optionLabel`: the name of the choice ("Embroidery"); null = an ordinary size-only product.
- Each version is stored in the variants' `colourName` (colour variants are switched off on the storefront, so that
  slot is free, and carts, orders, exchanges and emails already carry it). One variant per version and size; the
  version's price is the variants' `priceOverrideMinor`.
- `product_images.optionValue`: the version a photo shows; null = every version. The API refuses a tag that is not
  one of the product's versions.
- `order_items.optionLabel`: the name of the choice, kept on each order line.
- Migration `20261212100000_product_options` adds the three nullable columns; nothing existing changes.
- Search: structured data lists each version and size as its own variant (`variesBy` size and pattern), and the
  Google Merchant feed sends one row per version and size with the version as `g:pattern` and its own photo.

Code: `backend/src/modules/catalogue/productOptions.ts` (helpers and the rules above), the catalogue, cart and order
services; storefront `ProductDetailClient`, `VariantSelector`, `QuickView`, `lib/productMapper.ts`,
`lib/features.ts` (`lineOptionText`), and the admin product editor.
