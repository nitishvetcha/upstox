// Chart query rules shared by /api/intraday-chart and /api/daily-chart: stocks resolve by NSE symbol and never answer
// "Unknown index"; only a bad index id is a 404.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChartQuery, stockInstrumentKey } from "./chartTarget.ts";

const q = (s: string) => parseChartQuery(new URLSearchParams(s));

test("a known NSE stock symbol resolves to its NSE_EQ key", () => {
  const r = q("symbol=RELIANCE&minutes=5");
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.query.subject.kind, "STOCK");
  assert.equal(r.query.subject.name, "RELIANCE");
  assert.match(r.query.subject.key ?? "", /^NSE_EQ\|/);
  assert.equal(stockInstrumentKey("reliance"), r.query.subject.key, "lookup is case-insensitive");
});

test("an unknown stock is not an error: it has no key, so the card keeps its stored bars", () => {
  const r = q("symbol=NOTALISTEDSTOCK&minutes=5");
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.query.subject.key, null);
});

test("an index resolves to its registry id and key, from the symbol or the id; an unknown index is a 404", () => {
  // Lab cards send the symbol ("BANKNIFTY"); the registry id is "banknifty". Both must resolve.
  const sym = q("index=BANKNIFTY&minutes=2");
  const id = q("index=banknifty&minutes=2");
  assert.equal(sym.ok, true);
  assert.equal(id.ok, true);
  if (sym.ok && id.ok) {
    assert.equal(sym.query.subject.kind, "INDEX");
    assert.equal(sym.query.subject.name, "banknifty");
    assert.equal(sym.query.subject.key, id.query.subject.key);
    assert.match(sym.query.subject.key ?? "", /^NSE_INDEX\|/);
    assert.equal(sym.query.minutes, 2);
  }
  const bad = q("index=NOPE&minutes=5");
  assert.deepEqual(bad.ok ? null : [bad.status, bad.error], [404, "Unknown index: NOPE"]);
});

test("bad input is refused: symbol shape, minutes, option key, and a missing subject", () => {
  assert.equal(q("symbol=../etc&minutes=5").ok, false);
  assert.equal(q("symbol=RELIANCE&minutes=3").ok, false);
  assert.equal(q("symbol=RELIANCE&minutes=5&option=bad key").ok, false);
  assert.equal(q("minutes=5").ok, false);
});

test("an option key passes only in the NSE_FO|token shape", () => {
  const r = q("index=BANKNIFTY&minutes=5&option=NSE_FO|35058");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.query.option, "NSE_FO|35058");
});

test("symbols with '&' and '-' (M&M, BAJAJ-AUTO) are accepted", () => {
  assert.equal(q("symbol=M%26M&minutes=5").ok, true);
  assert.equal(q("symbol=BAJAJ-AUTO&minutes=5").ok, true);
});
