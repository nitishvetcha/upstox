import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_FILTER_VERSION, COLLECTOR_FILTER_VERSION, EXEC_V1_2_EFFECTIVE_FROM, EXEC_V1_2_FILTER_VERSION, EXEC_V1_EFFECTIVE_FROM,
} from "./executionFilters.ts";

describe("exec-v1.2 version constants", () => {
  it("v1.2 takes effect at 2026-12-12 00:00 IST, after the exec-v1.1 cutoff", () => {
    assert.equal(Date.parse(EXEC_V1_2_EFFECTIVE_FROM), Date.parse("2026-12-12T00:00:00+05:30"));
    assert.ok(Date.parse(EXEC_V1_2_EFFECTIVE_FROM) > Date.parse(EXEC_V1_EFFECTIVE_FROM));
  });

  it("the active version stays on exec-v1.1 until the v1.2 push", () => {
    assert.equal(ACTIVE_FILTER_VERSION, COLLECTOR_FILTER_VERSION);
    assert.match(COLLECTOR_FILTER_VERSION, /^exec-v1\.1/);
    assert.match(EXEC_V1_2_FILTER_VERSION, /^exec-v1\.2/);
  });

  it("exec-v1.1 cutoff is unchanged", () => {
    assert.equal(EXEC_V1_EFFECTIVE_FROM, "2026-12-09T18:30:00.000Z");
  });
});
