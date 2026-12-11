// The shared active-lot table: every live fallback reads it, and a positive provider lot always wins.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { INDEX_LOT_SIZES, indexLotSizeFromName, resolveIndexLot } from "./indexLotSizes.ts";

const DEC_2026 = new Date("2026-12-11T05:00:00.000Z");

describe("INDEX_LOT_SIZES (active 2026 table)", () => {
  it("lists the six indices at their exact lots", () => {
    assert.deepEqual(INDEX_LOT_SIZES, { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60, MIDCPNIFTY: 120, SENSEX: 20, BANKEX: 30 });
  });
});

describe("indexLotSizeFromName", () => {
  it("resolves each index named in free text", () => {
    assert.equal(indexLotSizeFromName("NIFTY 2026-11-23 25650 CE", DEC_2026), 65);
    assert.equal(indexLotSizeFromName("BANKNIFTY 2026-11-27 52000 PE", DEC_2026), 30);
    assert.equal(indexLotSizeFromName("BANK NIFTY", DEC_2026), 30, "spaced name, not read as NIFTY");
    assert.equal(indexLotSizeFromName("FINNIFTY 2026-11-25 24000 CE", DEC_2026), 60);
    assert.equal(indexLotSizeFromName("FIN NIFTY", DEC_2026), 60);
    assert.equal(indexLotSizeFromName("MIDCPNIFTY 2026-11-24 13000 CE", DEC_2026), 120);
    assert.equal(indexLotSizeFromName("NIFTY MIDCAP SELECT", DEC_2026), 120);
    assert.equal(indexLotSizeFromName("SENSEX 2026-11-28 84000 CE", DEC_2026), 20);
    assert.equal(indexLotSizeFromName("BANKEX 2026-11-28 58000 CE", DEC_2026), 30);
  });

  it("SENSEX is 20 in 2026 and the announced 25 from 2027-01-01 (IST)", () => {
    assert.equal(indexLotSizeFromName("SENSEX", new Date("2026-12-31T18:00:00.000Z")), 20, "2026-12-31 23:30 IST");
    assert.equal(indexLotSizeFromName("SENSEX", new Date("2026-12-31T18:40:00.000Z")), 25, "2027-01-01 00:10 IST");
  });

  it("returns null for anything that is not a listed index (never a guess)", () => {
    assert.equal(indexLotSizeFromName("NATURALGAS", DEC_2026), null);
    assert.equal(indexLotSizeFromName("EICHERMOT", DEC_2026), null);
  });
});

describe("resolveIndexLot: provider first, table only when the provider omits it", () => {
  it("a positive provider lot wins, even when it differs from the table", () => {
    assert.equal(resolveIndexLot(25, "SENSEX", DEC_2026), 25);
    assert.equal(resolveIndexLot(40, "NIFTY", DEC_2026), 40);
  });

  it("an omitted, zero, negative or non-finite provider lot falls back to the table", () => {
    assert.equal(resolveIndexLot(null, "SENSEX", DEC_2026), 20);
    assert.equal(resolveIndexLot(undefined, "BANKEX", DEC_2026), 30);
    assert.equal(resolveIndexLot(0, "MIDCPNIFTY", DEC_2026), 120);
    assert.equal(resolveIndexLot(-5, "FINNIFTY", DEC_2026), 60);
    assert.equal(resolveIndexLot(Number.NaN, "NIFTY", DEC_2026), 65);
  });

  it("no provider lot and no table entry yields null, so the caller fails closed", () => {
    assert.equal(resolveIndexLot(null, "NATURALGAS", DEC_2026), null);
  });
});
