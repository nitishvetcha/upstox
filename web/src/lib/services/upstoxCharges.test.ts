import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareCharges, fetchUpstoxBrokerage, fetchUpstoxMargin, internalOrderCharges, verifyEntryCharges } from "./upstoxCharges.ts";

const order = { instrumentKey: "NSE_FO|NIFTY26DEC22000CE", quantity: 75, price: 100, side: "BUY" as const };
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("Upstox charges verification (fail closed)", () => {
  it("compares Upstox's total with our modelled order charges within rupee tolerance", () => {
    const internal = internalOrderCharges(order);
    assert.ok(internal > 0, "the internal calculator prices a real order");
    assert.equal(compareCharges(internal + 0.5, internal).status, "MATCH");
    assert.equal(compareCharges(internal + 5, internal).status, "MISMATCH");
  });

  it("an unreadable Upstox answer is UNVERIFIED, never a match", () => {
    assert.equal(compareCharges(null, 20).status, "UNVERIFIED");
    assert.equal(compareCharges(Number.NaN, 20).status, "UNVERIFIED");
  });

  it("reads the brokerage total and returns null for a failed or unexpected response", async () => {
    const ok = async () => jsonRes({ status: "success", data: { charges: { total: 41.3 } } });
    assert.equal(await fetchUpstoxBrokerage("t", order, ok as typeof fetch), 41.3);
    assert.equal(await fetchUpstoxBrokerage("t", order, (async () => jsonRes({ status: "error" }, 400)) as typeof fetch), null);
    assert.equal(await fetchUpstoxBrokerage("t", order, (async () => jsonRes({ status: "success", data: {} })) as typeof fetch), null);
  });

  it("reads the required margin from the POST body it sends, to the margin path only", async () => {
    let sent: { url: string; method?: string; body: string } | null = null;
    const f = (async (url: string, init?: RequestInit) => {
      sent = { url: String(url), method: init?.method, body: String(init?.body) };
      return jsonRes({ status: "success", data: { required_margin: 152000 } });
    }) as typeof fetch;
    assert.equal(await fetchUpstoxMargin("t", order, f), 152000);
    assert.match(sent!.url, /\/v2\/charges\/margin$/);
    assert.equal(sent!.method, "POST");
    assert.deepEqual(JSON.parse(sent!.body).instruments[0], { instrument_key: order.instrumentKey, quantity: 75, transaction_type: "BUY", product: "I", price: 100 });
    assert.equal(await fetchUpstoxMargin("t", order, (async () => jsonRes({ status: "error" }, 400)) as typeof fetch), null);
  });

  it("a verification run logs one record and never throws when Upstox is down", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charges-"));
    const logFile = path.join(dir, "charges.jsonl");
    const down = (async () => { throw new Error("network down"); }) as typeof fetch;
    const rec = await verifyEntryCharges({ token: "t", tradeId: "T1", order, logFile, fetchImpl: down });
    assert.equal(rec.comparison.status, "UNVERIFIED");
    assert.equal(rec.upstoxMargin, null);
    assert.equal(rec.internalCapital, 7500, "100 × 75 is the capital the long premium ties up");
    assert.equal(rec.marginVsCapital, null);
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]!).tradeId, "T1");
  });
});
