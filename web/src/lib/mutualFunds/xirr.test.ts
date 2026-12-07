// XIRR: a single buy-and-sell has a known rate, and a multi-flow SIP nets to zero at the returned rate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { yearsBetween } from "./nav.ts";
import { xirr, type CashFlow } from "./xirr.ts";

test("XIRR of one buy and one sell is the annual rate that turns the buy into the sell", () => {
  const flows: CashFlow[] = [{ date: "2020-01-01", amount: -100 }, { date: "2021-01-01", amount: 110 }];
  const t = yearsBetween("2020-01-01", "2021-01-01");
  assert.ok(Math.abs((xirr(flows) ?? NaN) - (1.1 ** (1 / t) - 1)) < 1e-6);
});

test("XIRR of a multi-flow SIP nets to zero present value at the returned rate", () => {
  const flows: CashFlow[] = [];
  for (let m = 0; m < 12; m++) flows.push({ date: `2025-${String(m + 1).padStart(2, "0")}-01`, amount: -1000 });
  flows.push({ date: "2026-01-01", amount: 13_000 });
  const rate = xirr(flows);
  assert.ok(rate !== null);
  let pv = 0;
  for (const f of flows) pv += f.amount / (1 + rate!) ** yearsBetween("2025-01-01", f.date);
  assert.ok(Math.abs(pv) < 1e-4);
});

test("XIRR is null without both a payment and a receipt", () => {
  assert.equal(xirr([{ date: "2025-01-01", amount: -100 }, { date: "2026-01-01", amount: -10 }]), null);
  assert.equal(xirr([{ date: "2025-01-01", amount: -100 }]), null);
});
