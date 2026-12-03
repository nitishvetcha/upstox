// The preload is the only thing keeping test writes out of .data, so it gets its own check.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

const ISOLATED = [
  "OPERATOR_SESSION_FILE",
  "OPERATOR_PIN_FILE",
  "HISTORICAL_DATA_DIR",
  "SIGNAL_AUDIT_DIR",
  "MONITOR_LOG_DIR",
  "COLLECTION_LOG_DIR",
  "TRACKED_PICKS_DIR",
  "HEARTBEAT_DIR",
  "PAPER_OPPORTUNITY_DIR",
];

describe("test isolation preload", () => {
  it("points each on-disk store at .test-data and keeps an explicit value", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PAPER_OPPORTUNITY_DIR: "explicit-dir" };
    for (const name of ISOLATED) if (name !== "PAPER_OPPORTUNITY_DIR") delete env[name];
    const code = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(ISOLATED)}.map((n) => [n, process.env[n]]))))`;
    const preload = new URL("./testIsolation.ts", import.meta.url).href;
    const out = spawnSync(process.execPath, ["--experimental-strip-types", "--import", preload, "-e", code], { env, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    const child: Record<string, string> = JSON.parse(out.stdout);
    for (const name of ISOLATED) {
      if (name === "PAPER_OPPORTUNITY_DIR") assert.equal(child[name], "explicit-dir");
      else assert.match(child[name], /^\.test-data\//, name);
    }
  });

  it("is loaded by the npm test script", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    assert.match(pkg.scripts.test, /--import \.\/src\/testIsolation\.ts/);
  });
});
