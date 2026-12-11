import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeDepthHealth, diagnosticsTone, unknownDepthHealth, DEPTH_STALE_MS, type DepthHealth } from "./depthHealthCore.ts";
import { loadDepthHealth } from "./depthHealth.ts";

const NOW = 1_800_000_000_000;

describe("computeDepthHealth (mock quote state)", () => {
  it("empty store: no depth, source none, nulls for feed fields", () => {
    const h = computeDepthHealth([], NOW);
    assert.deepEqual(h, { quoteCount: 0, latestFeedTs: null, serverClockMs: NOW, deltaMs: null, staleCount: 0, source: "none" });
  });

  it("LTP-only quotes (no book stamp) are counted but are not websocket depth", () => {
    const h = computeDepthHealth([{ depthFeedTs: null }, { depthFeedTs: null }], NOW);
    assert.equal(h.quoteCount, 2);
    assert.equal(h.source, "none");
    assert.equal(h.latestFeedTs, null);
    assert.equal(h.deltaMs, null);
  });

  it("latest feed ts is the maximum stamp, not the last quote's", () => {
    const h = computeDepthHealth([{ depthFeedTs: NOW - 2_000 }, { depthFeedTs: NOW - 800 }, { depthFeedTs: NOW - 9_000 }], NOW);
    assert.equal(h.latestFeedTs, NOW - 800);
    assert.equal(h.deltaMs, 800);
    assert.equal(h.source, "websocket");
    assert.equal(h.staleCount, 0);
  });

  it("staleCount counts book stamps older than 30s, and skips quotes without a stamp", () => {
    const h = computeDepthHealth(
      [
        { depthFeedTs: NOW - 1_000 },
        { depthFeedTs: NOW - DEPTH_STALE_MS - 1 },
        { depthFeedTs: NOW - DEPTH_STALE_MS }, // exactly 30s is not older than 30s
        { depthFeedTs: null },
      ],
      NOW,
    );
    assert.equal(h.quoteCount, 4);
    assert.equal(h.staleCount, 1);
    assert.equal(h.deltaMs, 1_000);
  });

  it("ignores non-finite stamps instead of letting them poison the max", () => {
    const h = computeDepthHealth([{ depthFeedTs: Number.NaN }, { depthFeedTs: Infinity }, { depthFeedTs: NOW - 500 }], NOW);
    assert.equal(h.latestFeedTs, NOW - 500);
    assert.equal(h.deltaMs, 500);
  });
});

describe("diagnosticsTone", () => {
  const at = (deltaMs: number | null, source: DepthHealth["source"] = "websocket"): DepthHealth => ({
    quoteCount: 1, latestFeedTs: deltaMs === null ? null : NOW - deltaMs, serverClockMs: NOW, deltaMs, staleCount: 0, source,
  });

  it("green below 5000 ms", () => {
    assert.equal(diagnosticsTone(at(0)), "green");
    assert.equal(diagnosticsTone(at(4_999)), "green");
  });

  it("amber from 5000 up to, not including, 30000 ms", () => {
    assert.equal(diagnosticsTone(at(5_000)), "amber");
    assert.equal(diagnosticsTone(at(29_999)), "amber");
  });

  it("red from 30000 ms", () => {
    assert.equal(diagnosticsTone(at(30_000)), "red");
    assert.equal(diagnosticsTone(at(120_000)), "red");
  });

  it("red when the source is none, even with a fresh delta", () => {
    assert.equal(diagnosticsTone(at(100, "none")), "red");
  });

  it("red when the source is unknown", () => {
    assert.equal(diagnosticsTone(unknownDepthHealth(NOW)), "red");
  });
});

describe("loadDepthHealth (fail closed)", () => {
  it("reads the quotes it is given", () => {
    const h = loadDepthHealth(NOW, { getAllQuotes: () => [{ depthFeedTs: NOW - 1_200 }] });
    assert.equal(h.source, "websocket");
    assert.equal(h.deltaMs, 1_200);
  });

  it("returns unknown with nulls when the store throws", () => {
    const h = loadDepthHealth(NOW, {
      getAllQuotes: () => {
        throw new Error("quote store offline");
      },
    });
    assert.deepEqual(h, { quoteCount: null, latestFeedTs: null, serverClockMs: NOW, deltaMs: null, staleCount: null, source: "unknown" });
  });

  it("returns unknown when the store does not return an array", () => {
    const h = loadDepthHealth(NOW, { getAllQuotes: () => ({ size: 3 }) as unknown as [] });
    assert.equal(h.source, "unknown");
    assert.equal(h.quoteCount, null);
  });
});
