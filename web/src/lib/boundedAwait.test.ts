import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { boundedAwait } from "./boundedAwait.ts";

describe("boundedAwait", () => {
  it("returns the work's value when it finishes in time", async () => {
    assert.equal(await boundedAwait(Promise.resolve(7), 1_000, 0), 7);
  });

  it("returns the fallback when the work is slower than the bound", async () => {
    const slow = new Promise<number>((resolve) => setTimeout(() => resolve(1), 200));
    assert.equal(await boundedAwait(slow, 10, -1), -1);
  });

  it("still propagates a rejection from the work", async () => {
    await assert.rejects(boundedAwait(Promise.reject(new Error("boom")), 1_000, 0), /boom/);
  });
});
