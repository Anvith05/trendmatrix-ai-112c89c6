import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recommendationQuoteSnapshot } from "./yahoo.server";

describe("recommendation quote snapshot", () => {
  it("pairs the rounded live quote with its exact source timestamp", () => {
    const snapshot = recommendationQuoteSnapshot({
      ltp: 1234.567,
      priceAsOf: Date.parse("2026-11-30T08:03:15.000Z"),
    });

    assert.deepEqual(snapshot, {
      entry_price: 1234.57,
      recommended_at: "2026-11-30T08:03:15.000Z",
    });
  });

  it("rejects invalid quote prices instead of saving mismatched entries", () => {
    assert.throws(() => recommendationQuoteSnapshot({
      ltp: 0,
      priceAsOf: Date.parse("2026-11-30T08:03:15.000Z"),
    }), { message: "Invalid quote price" });
  });
});