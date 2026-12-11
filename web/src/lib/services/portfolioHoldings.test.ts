// Holdings parsing: Upstox rows and the CSV fallback, both fail closed on malformed input.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStockHoldings, parseHoldingsCsv, parseUpstoxHoldings } from "./portfolioHoldings.ts";

describe("parseUpstoxHoldings", () => {
  it("keeps rows with a symbol and a positive quantity; skips the rest, never guesses", () => {
    const rows = parseUpstoxHoldings([
      { trading_symbol: "reliance", quantity: 10, average_price: 2400 },
      { trading_symbol: "TCS", quantity: 0 },
      { quantity: 5 },
      { trading_symbol: "INFY", quantity: 3 },
    ]);
    assert.deepEqual(rows, [
      { symbol: "RELIANCE", quantity: 10, avgPrice: 2400 },
      { symbol: "INFY", quantity: 3, avgPrice: null },
    ]);
  });

  it("a non-array body is rejected", () => {
    assert.equal(parseUpstoxHoldings({ data: [] }), null);
  });
});

describe("parseHoldingsCsv", () => {
  it("parses the header and rows, with a blank avg_price allowed", () => {
    assert.deepEqual(parseHoldingsCsv("symbol,quantity,avg_price\nreliance,10,2400\nINFY,3,\n"), [
      { symbol: "RELIANCE", quantity: 10, avgPrice: 2400 },
      { symbol: "INFY", quantity: 3, avgPrice: null },
    ]);
  });

  it("a bad header or any bad row rejects the whole file", () => {
    assert.equal(parseHoldingsCsv("ticker,qty\nTCS,1\n"), null);
    assert.equal(parseHoldingsCsv("symbol,quantity,avg_price\nTCS,-1,100\n"), null);
    assert.equal(parseHoldingsCsv("symbol,quantity,avg_price\nTCS,1,100\nBAD SYM,2,3\n"), null);
    assert.equal(parseHoldingsCsv("symbol,quantity,avg_price\nTCS,1,100,extra\n"), null);
  });
});

describe("loadStockHoldings", () => {
  it("without a token and with no CSV, the source is unavailable (no empty list shown as holdings)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holdings-"));
    try {
      const r = await loadStockHoldings(null, join(dir, "missing.csv"));
      assert.equal(r.source, "UNAVAILABLE");
      assert.deepEqual(r.holdings, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without a token, a valid CSV is the source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holdings-"));
    try {
      const file = join(dir, "h.csv");
      writeFileSync(file, "symbol,quantity,avg_price\nTCS,2,3500\n");
      const r = await loadStockHoldings(null, file);
      assert.equal(r.source, "CSV");
      assert.equal(r.holdings.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
