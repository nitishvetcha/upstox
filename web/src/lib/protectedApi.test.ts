import { test } from "node:test";
import assert from "node:assert/strict";
import { isProtectedApiPath } from "./protectedApi.ts";
import { requireOperator } from "./operatorSession.ts";
import { safeProbeFailure, PROBE_FAILURE_DETAIL } from "./probeSafety.ts";

test("backtest and paper-trading routes are protected", () => {
  for (const p of ["/api/backtest/run", "/api/backtest/runs", "/api/backtest/runs/abc", "/api/backtest/walk-forward/x/trades",
    "/api/paper-trades", "/api/paper-trading/portfolio", "/api/paper-trading/trades/1", "/api/paper-opportunities", "/api/paper-opportunities/collect",
    "/api/recommendations/42/paper-trade"]) {
    assert.equal(isProtectedApiPath(p), true, p);
  }
});

test("login, logout, status, health and ordinary routes stay open", () => {
  for (const p of ["/api/auth/login", "/api/auth/logout", "/api/auth/status", "/api/breadth/nifty",
    "/api/option-chain/nifty", "/api/saved-picks", "/login", "/"]) {
    assert.equal(isProtectedApiPath(p), false, p);
  }
});

test("lookalike prefixes are not protected", () => {
  assert.equal(isProtectedApiPath("/api/backtestx"), false);
  assert.equal(isProtectedApiPath("/api/paper-tradingfoo"), false);
});

// Operator-only exports, evidence and auth health. Auth health moved out of the open list on purpose.
const OPERATOR_ONLY = [
  "/api/strategy/evidence",
  "/api/strategy/evidence/export",
  "/api/recommendations",
  "/api/recommendations/export",
  "/api/recommendations/evaluation/export",
  "/api/performance/run-1/export",
  "/api/performance/run-1/trades",
  "/api/auth/health",
];

test("export, evidence and auth health routes require the operator", () => {
  for (const p of OPERATOR_ONLY) assert.equal(isProtectedApiPath(p), true, p);
});

test("an unauthenticated request to an operator-only route gets 401", () => {
  const denied = requireOperator(new Request("http://localhost/api/strategy/evidence/export"), { ...process.env, OPERATOR_TOKEN: "" });
  assert.ok(denied, "a refusal is returned");
  assert.equal(denied!.status, 401);
});

test("auth status and login stay open", () => {
  assert.equal(isProtectedApiPath("/api/auth/status"), false);
  assert.equal(isProtectedApiPath("/api/auth/login"), false);
});

test("auth health failure detail is a fixed message with no upstream text", () => {
  assert.equal(safeProbeFailure(), PROBE_FAILURE_DETAIL);
  assert.doesNotMatch(safeProbeFailure(), /token|Bearer|http|status/i);
});
