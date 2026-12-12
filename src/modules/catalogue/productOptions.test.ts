import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeOptionLabel, variantImageUrl } from "./productOptions.js";

describe("productOptions", () => {
  const images = [
    { url: "/u/cover.jpg", isCover: true, optionValue: null },
    { url: "/u/high.jpg", isCover: false, optionValue: "High Embroidery" },
    { url: "/u/low.jpg", isCover: false, optionValue: "Low Embroidery" },
  ];

  it("shows the photo of the line's version", () => {
    const product = { optionLabel: "Embroidery", images };
    assert.equal(variantImageUrl(product, { colourName: "High Embroidery" }, "/p.png"), "/u/high.jpg");
    assert.equal(variantImageUrl(product, { colourName: "Low Embroidery" }, "/p.png"), "/u/low.jpg");
  });

  it("falls back to the cover for a version without its own photo, and for ordinary products", () => {
    assert.equal(variantImageUrl({ optionLabel: "Embroidery", images }, { colourName: "Medium Embroidery" }, "/p.png"), "/u/cover.jpg");
    // an ordinary product never uses version tags, even if some are left in the data
    assert.equal(variantImageUrl({ optionLabel: null, images }, { colourName: "High Embroidery" }, "/p.png"), "/u/cover.jpg");
    assert.equal(variantImageUrl({ optionLabel: null, images: [] }, { colourName: "Standard" }, "/p.png"), "/p.png");
  });

  it("stores the option name trimmed, and empty as no option", () => {
    assert.equal(normalizeOptionLabel("  Embroidery "), "Embroidery");
    assert.equal(normalizeOptionLabel(""), null);
    assert.equal(normalizeOptionLabel(null), null);
    assert.equal(normalizeOptionLabel(undefined), null);
    assert.throws(() => normalizeOptionLabel("x".repeat(41)), /40 characters/);
    assert.throws(() => normalizeOptionLabel(5), /must be text/);
  });
});
