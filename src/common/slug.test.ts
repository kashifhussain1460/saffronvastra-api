import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { legacySlugFromText, slugFromText, SLUG_MAX_LENGTH } from './slug.js';

describe('slugFromText', () => {
  it('hyphenates and lower-cases a short name unchanged in length', () => {
    assert.equal(slugFromText('Black Velvet Suzani Jacket & Kimono'), 'black-velvet-suzani-jacket-kimono');
  });

  it('cuts a long Etsy title at a word boundary, never mid-word', () => {
    const title =
      'Mustard Yellow Embroidered Waistcoat Vest | Floral Threadwork Sleeveless Jacket | Boho Ethnic Open Front Vest | Statement Layering Clothing';
    const slug = slugFromText(title);
    assert.ok(slug.length <= SLUG_MAX_LENGTH, `length ${slug.length}`);
    assert.ok(legacySlugFromText(title).startsWith(slug));
    assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    // the next character of the full slug is a hyphen, so the last word is whole
    assert.equal(legacySlugFromText(title)[slug.length], '-');
  });

  it('keeps a slug that ends exactly at the limit', () => {
    const exact = 'a'.repeat(SLUG_MAX_LENGTH);
    assert.equal(slugFromText(exact), exact);
  });

  it('falls back to a hard cut when one word is longer than the limit', () => {
    assert.equal(slugFromText('x'.repeat(100)).length, SLUG_MAX_LENGTH);
  });

  it('drops accents', () => {
    assert.equal(slugFromText('Café Crème'), 'cafe-creme');
  });
});

describe('legacySlugFromText', () => {
  it('keeps the old 120-character cut', () => {
    assert.equal(legacySlugFromText('word '.repeat(40)).length, 120);
  });
});
