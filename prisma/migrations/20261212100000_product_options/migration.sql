-- Product versions (for example embroidery level): the choice's name on the product, the version a photo shows, and
-- the choice's name kept on each order line. All nullable: existing products, photos and orders are unchanged.
ALTER TABLE "products" ADD COLUMN "optionLabel" TEXT;
ALTER TABLE "product_images" ADD COLUMN "optionValue" TEXT;
ALTER TABLE "order_items" ADD COLUMN "optionLabel" TEXT;
