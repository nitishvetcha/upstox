import { it } from "node:test";
import assert from "node:assert/strict";
import { execV1Block } from "./optionLegGuard.ts";
import type { TradePlan } from "../types.ts";

const plan = { rejected: null } as TradePlan;

it("Exec-V1's own refusal, or a view the other way, blocks the scanner's contract", () => {
  assert.equal(execV1Block({ status: "TRADE", plan, blockers: [], bias: "BULLISH" }, "CE"), null);
  assert.match(execV1Block({ status: "TRADE", plan, blockers: [], bias: "BULLISH" }, "PE")!, /other way/);
  assert.match(execV1Block({ status: "NO TRADE", plan: null, blockers: ["Event risk: bank news"], bias: "BULLISH" }, "CE")!, /Event risk: bank news/);
  assert.match(execV1Block({ status: "WAIT", plan, blockers: [], bias: "BULLISH" }, "CE")!, /no trade plan/);
});
