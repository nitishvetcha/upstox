// Collector lot resolution: the provider's lot wins; otherwise the shared table; commodities keep their own lot.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lotSizeForLabel } from "./liveOpportunityCollector.ts";

describe("lotSizeForLabel", () => {
  it("SENSEX with no provider lot resolves to 20, never 25", () => {
    assert.equal(lotSizeForLabel("SENSEX", null), 20);
    assert.equal(lotSizeForLabel("SENSEX"), 20);
  });

  it("NIFTY 65, BANKNIFTY 30, FINNIFTY 60, MIDCPNIFTY 120, BANKEX 30 with no provider lot", () => {
    assert.equal(lotSizeForLabel("NIFTY", null), 65);
    assert.equal(lotSizeForLabel("BANKNIFTY", null), 30);
    assert.equal(lotSizeForLabel("FINNIFTY", null), 60);
    assert.equal(lotSizeForLabel("MIDCPNIFTY", null), 120);
    assert.equal(lotSizeForLabel("BANKEX", null), 30);
  });

  it("a positive provider lot always wins, even when it differs from the table", () => {
    assert.equal(lotSizeForLabel("SENSEX", 25), 25);
    assert.equal(lotSizeForLabel("NIFTY", 75), 75);
  });

  it("a non-positive provider lot falls back to the table", () => {
    assert.equal(lotSizeForLabel("SENSEX", 0), 20);
    assert.equal(lotSizeForLabel("FINNIFTY", -1), 60);
  });
});
