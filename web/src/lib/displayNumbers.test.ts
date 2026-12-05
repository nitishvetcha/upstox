import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { numText, signedText } from "./displayNumbers.ts";

describe("display numbers", () => {
  it("shows a missing, NaN or infinite value as a dash, never as NaN or Infinity", () => {
    for (const v of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(numText(v), "—");
      assert.equal(signedText(v), "—");
    }
  });

  it("formats a finite number to the requested digits, with a plus sign for zero and above in signedText", () => {
    assert.equal(numText(1.456), "1.46");
    assert.equal(numText(3, 0), "3");
    assert.equal(signedText(0), "+0.00");
    assert.equal(signedText(2.4, 1), "+2.4");
    assert.equal(signedText(-1.5, 1), "-1.5");
  });
});
