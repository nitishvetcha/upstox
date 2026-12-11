import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildBotDepthRecord, tickBotDepthHealth, writeBotDepthRecord } from "./botDepthHealthWriter.ts";
import { readBotFile } from "../overview/depthHealth.ts";
import { botDepthFrom } from "../overview/depthHealthCore.ts";

const quotes = [{ depthFeedTs: 1000 }, { depthFeedTs: 2000 }, { depthFeedTs: null }];

describe("buildBotDepthRecord", () => {
  it("reports websocket with the newest book frame while streaming", () => {
    assert.deepEqual(buildBotDepthRecord(quotes, "STREAMING", 2500), { writtenAt: 2500, quoteCount: 3, latestFeedTs: 2000, source: "websocket" });
  });

  it("reports none when the stream is not up, even with stamps on hand", () => {
    assert.equal(buildBotDepthRecord(quotes, "CONNECTED", 2500).source, "none");
    assert.equal(buildBotDepthRecord(quotes, "DISCONNECTED", 2500).source, "none");
  });

  it("reports none while streaming but no book frame has arrived", () => {
    const r = buildBotDepthRecord([{ depthFeedTs: null }], "STREAMING", 2500);
    assert.equal(r.source, "none");
    assert.equal(r.latestFeedTs, null);
  });
});

describe("bot depth file round trip through the panel's reader", () => {
  let dir: string;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-depth-")); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("a streaming record reads back as websocket and is not stale", () => {
    const file = path.join(dir, "live.json");
    writeBotDepthRecord(buildBotDepthRecord(quotes, "STREAMING", 5000), file);
    const depth = botDepthFrom(readBotFile(file), 6000);
    assert.equal(depth.source, "websocket");
    assert.equal(depth.quoteCount, 3);
    assert.equal(depth.ageMs, 1000);
    assert.equal(fs.existsSync(`${file}.tmp`), false, "the temp file is renamed away");
  });

  it("a dead-stream record reads back as none", () => {
    const file = path.join(dir, "dead.json");
    writeBotDepthRecord(buildBotDepthRecord(quotes, "ERROR", 5000), file);
    assert.equal(botDepthFrom(readBotFile(file), 6000).source, "none");
  });
});

describe("tickBotDepthHealth", () => {
  it("never throws on a write error: it is logged once and the bot loop continues", () => {
    const blocker = path.join(os.tmpdir(), `bot-depth-blocker-${process.pid}`);
    fs.writeFileSync(blocker, "not a directory");
    process.env.BOT_DEPTH_HEALTH_FILE = path.join(blocker, "bot-depth-health.json");
    try {
      assert.doesNotThrow(() => tickBotDepthHealth(Date.now()));
      assert.doesNotThrow(() => tickBotDepthHealth(Date.now()));
    } finally {
      delete process.env.BOT_DEPTH_HEALTH_FILE;
      fs.rmSync(blocker, { force: true });
    }
  });
});
