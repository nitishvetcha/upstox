// Server-side depth health. Reads the in-process quote store and the bot's depth file (both read-only).
// Fails closed: any read problem yields "unknown", never a green reading.
import fs from "node:fs";
import path from "node:path";
import { quoteManager } from "../services/streamingQuoteManager.ts";
import { logEvent } from "../ops/structuredLog.ts";
import {
  botDepthFrom,
  computeNextDepth,
  unknownBotDepth,
  unknownNextDepth,
  type BotFileRead,
  type DepthHealth,
  type NextDepth,
} from "./depthHealthCore.ts";

type QuoteReader = { getAllQuotes(): ReadonlyArray<{ depthFeedTs: number | null }> };

// The summary is polled every few seconds, so each failure reason is logged at most once a minute.
const lastLoggedMs = new Map<string, number>();
function logOnce(now: number, event: string, reason: string) {
  if (now - (lastLoggedMs.get(event) ?? 0) < 60_000) return;
  lastLoggedMs.set(event, now);
  logEvent("warn", event, { reason });
}

export function botDepthFilePath(): string {
  return process.env.BOT_DEPTH_HEALTH_FILE ?? path.join(process.cwd(), ".data", "bot-depth-health.json");
}

export function loadNextDepth(now = Date.now(), reader: QuoteReader = quoteManager): NextDepth {
  try {
    const quotes = reader.getAllQuotes();
    if (!Array.isArray(quotes)) throw new Error("getAllQuotes did not return an array");
    return computeNextDepth(quotes, now);
  } catch (err) {
    logOnce(now, "DEPTH_HEALTH_NEXT_UNKNOWN", err instanceof Error ? err.message : String(err));
    return unknownNextDepth();
  }
}

export function readBotFile(file: string): BotFileRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  try {
    return { kind: "data", raw: JSON.parse(text) };
  } catch {
    return { kind: "unreadable" };
  }
}

export function loadBotDepth(now = Date.now(), file = botDepthFilePath()) {
  try {
    return botDepthFrom(readBotFile(file), now);
  } catch (err) {
    logOnce(now, "DEPTH_HEALTH_BOT_UNKNOWN", err instanceof Error ? err.message : String(err));
    return unknownBotDepth();
  }
}

export function loadDepthHealth(now = Date.now(), reader: QuoteReader = quoteManager, botFile = botDepthFilePath()): DepthHealth {
  return { serverClockMs: now, next: loadNextDepth(now, reader), bot: loadBotDepth(now, botFile) };
}
