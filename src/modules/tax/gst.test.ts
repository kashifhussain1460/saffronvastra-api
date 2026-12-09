import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apparelGstRatePercent, gstForPiece, gstIncluded, gstOnTop, hsnChapter, isApparelHsn, orderLinesGst } from "./gst.js";

describe("orderLinesGst (checkout)", () => {
  it("₹2,949 jacket with FIRSTORDER: 5% on ₹2,359.20 = ₹117.96 (not 12% of ₹2,949)", () => {
    const [line] = orderLinesGst([{ lineTotalMinor: 2_949_00, quantity: 1, discounted: true }], 589_80);
    assert.deepEqual(line, { discountMinor: 589_80, taxableMinor: 2_359_20, ratePercent: 5, gstMinor: 117_96 });
  });

  it("the same jacket at full price is above ₹2,500, so 18%", () => {
    const [line] = orderLinesGst([{ lineTotalMinor: 2_949_00, quantity: 1, discounted: false }], 0);
    assert.equal(line.ratePercent, 18);
    assert.equal(line.gstMinor, 530_82);
    assert.equal(line.gstMinor, gstOnTop(2_949_00).gstMinor, "checkout and the pricing audit agree");
  });

  it("shares the discount over the discounted lines by value; the shares add up exactly", () => {
    const lines = [
      { lineTotalMinor: 2_949_00, quantity: 1, discounted: true },
      { lineTotalMinor: 4_598_00, quantity: 2, discounted: true }, // two vests at ₹2,299
      { lineTotalMinor: 4_999_00, quantity: 1, discounted: false }, // on a sale that blocks codes
    ];
    const discount = 1_509_40; // 20% of ₹7,547
    const out = orderLinesGst(lines, discount);
    assert.equal(out[0].discountMinor + out[1].discountMinor, discount);
    assert.equal(out[2].discountMinor, 0);
    assert.equal(out[0].discountMinor, 589_80);
    assert.equal(out[1].taxableMinor, 3_678_40); // ₹1,839.20 per vest -> 5%
    assert.equal(out[1].ratePercent, 5);
    assert.equal(out[2].ratePercent, 18);
    assert.equal(out[2].gstMinor, 899_82);
  });

  it("decides the slab per piece, not per line", () => {
    assert.equal(orderLinesGst([{ lineTotalMinor: 5_000_00, quantity: 2, discounted: false }], 0)[0].ratePercent, 5); // ₹2,500 each
    assert.equal(orderLinesGst([{ lineTotalMinor: 5_200_00, quantity: 2, discounted: false }], 0)[0].ratePercent, 18); // ₹2,600 each
  });

  it("never takes off more than the discounted lines are worth", () => {
    const [a, b] = orderLinesGst(
      [
        { lineTotalMinor: 1_000_00, quantity: 1, discounted: true },
        { lineTotalMinor: 3_000_00, quantity: 1, discounted: false },
      ],
      5_000_00
    );
    assert.equal(a.taxableMinor, 0);
    assert.equal(b.taxableMinor, 3_000_00);
  });
});

describe("apparel GST slab (from 22 Sep 2025)", () => {
  it("is 5% up to ₹2,500 per piece and 18% above", () => {
    assert.equal(apparelGstRatePercent(1_000_00), 5);
    assert.equal(apparelGstRatePercent(2_500_00), 5); // "not exceeding ₹2,500"
    assert.equal(apparelGstRatePercent(2_500_01), 18);
    assert.equal(apparelGstRatePercent(2_949_00), 18);
  });

  it("adds GST on top of a pre-GST value", () => {
    assert.deepEqual(gstOnTop(2_359_20), { taxableMinor: 2_359_20, gstMinor: 117_96, grossMinor: 2_477_16, ratePercent: 5, ambiguous: false });
    assert.deepEqual(gstOnTop(2_949_00), { taxableMinor: 2_949_00, gstMinor: 530_82, grossMinor: 3_479_82, ratePercent: 18, ambiguous: false });
  });

  it("splits a GST-inclusive price and flags the band that fits neither slab", () => {
    const low = gstIncluded(2_359_20); // ÷1.05 = 2,246.86 <= 2,500
    assert.equal(low.ratePercent, 5);
    assert.equal(low.taxableMinor + low.gstMinor, 2_359_20);
    assert.equal(low.ambiguous, false);

    assert.equal(gstIncluded(2_625_00).ratePercent, 5); // exactly 2,500 x 1.05
    for (const gross of [2_625_01, 2_949_00, 2_950_00]) {
      const split = gstIncluded(gross);
      assert.equal(split.ambiguous, true, `₹${gross / 100} should be ambiguous`);
      assert.equal(split.ratePercent, 18, "ambiguous prices are treated at the higher rate");
    }
    const high = gstIncluded(2_999_00); // ÷1.18 = 2,541.53 > 2,500
    assert.equal(high.ratePercent, 18);
    assert.equal(high.ambiguous, false);
  });

  it("charges nothing when the business is not registered", () => {
    assert.deepEqual(gstForPiece(2_949_00, "unregistered"), { taxableMinor: 2_949_00, gstMinor: 0, grossMinor: 2_949_00, ratePercent: 0, ambiguous: false });
  });
});

describe("HSN", () => {
  it("accepts chapter 61 and 62 clothing codes only", () => {
    assert.equal(isApparelHsn("6204"), true);
    assert.equal(isApparelHsn("6211 42 90"), true);
    assert.equal(isApparelHsn("61043200"), true);
    assert.equal(isApparelHsn("5810"), false); // embroidery in the piece, not a garment
    assert.equal(isApparelHsn("62"), false); // too short to classify
    assert.equal(isApparelHsn(null), false);
    assert.equal(hsnChapter("6204"), "62");
  });
});
