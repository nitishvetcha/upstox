// The bot's depth-health file for the Live Diagnostics panel (overview/depthHealth.ts reads it). The bot loop writes it every
// 30 s. If the bot is not running, the file is absent or ages out, and the panel shows grey or red.
import * as fs from "node:fs";
import * as path from "node:path";
import { BOT_DEPTH_DURABLE_NAME, botDepthFilePath } from "../overview/depthHealth.ts";
import { computeNextDepth } from "../overview/depthHealthCore.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { saveDurableState } from "./supabasePersistence.ts";
import { upstoxStreamClient } from "./upstoxStreamClient.ts";

export interface BotDepthRecord {
  writtenAt: number; // epoch ms
  quoteCount: number;
  latestFeedTs: number | null;
  source: "websocket" | "none";
}

// "websocket" only while the stream is up and at least one book frame has arrived. Otherwise "none".
export function buildBotDepthRecord(quotes: ReadonlyArray<{ depthFeedTs: number | null }>, streamStatus: string, now: number): BotDepthRecord {
  const next = computeNextDepth(quotes, now);
  const streaming = streamStatus === "STREAMING" && next.latestFeedTs !== null;
  return { writtenAt: now, quoteCount: next.quoteCount ?? 0, latestFeedTs: next.latestFeedTs, source: streaming ? "websocket" : "none" };
}

export function writeBotDepthRecord(record: BotDepthRecord, file: string = botDepthFilePath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, file); // atomic: the panel never reads a half-written file
}

let writeFailureLogged = false;

// Fail closed: a write error is logged once and never stops the bot loop.
export function tickBotDepthHealth(now: number = Date.now()): void {
  try {
    const record = buildBotDepthRecord(quoteManager.getAllQuotes(), upstoxStreamClient.getStatus(), now);
    writeBotDepthRecord(record);
    // No-op without DATABASE_URL (saveDurableState returns false). Failures never stop the loop; the file stays the fallback.
    void saveDurableState(BOT_DEPTH_DURABLE_NAME, record);
  } catch (err) {
    if (!writeFailureLogged) {
      writeFailureLogged = true;
      logEvent("warn", "BOT_DEPTH_HEALTH_WRITE_FAILED", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
