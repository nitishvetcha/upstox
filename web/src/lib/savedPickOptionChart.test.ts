// Option picks chart from the premium feed: the mode is OPTION only when the pick carries its contract key, and the URL names the
// underlying as index and the key as option.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chartModeFor, chartUrlFor, underlyingOf } from "./savedPickChart.ts";

const option = { instrument: "NIFTY 2026-12-10 24500 CE", instrumentType: "INDEX_OPTION" as const, note: "", instrumentKey: "NSE_FO|35123" };

test("an option pick with its contract key charts in OPTION mode, served by the option URL", () => {
  assert.equal(chartModeFor(option), "OPTION");
  assert.equal(chartUrlFor(option, "OPTION"), "/api/intraday-chart?index=NIFTY&option=NSE_FO%7C35123&minutes=5");
});

test("an option pick saved before its key was stored has no chart", () => {
  const legacy = { ...option, instrumentKey: null };
  assert.equal(chartModeFor(legacy), "NONE");
  assert.equal(chartUrlFor(legacy, "NONE"), null);
});

test("underlyingOf takes the first token of the instrument label, upper-cased", () => {
  assert.equal(underlyingOf("banknifty 2026-12-10 52000 PE"), "BANKNIFTY");
  assert.equal(underlyingOf("  "), null);
});
