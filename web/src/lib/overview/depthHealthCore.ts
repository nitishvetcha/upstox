// Depth-health math. Pure: no store, file or logger imports, so the client card can import this file.
// A quote's depthFeedTs is stamped only from a WebSocket frame that carried a book (bid and ask).
// Simulation and REST-fallback ticks never set it, so a non-null stamp means real depth arrived.

export const DEPTH_GREEN_MS = 5_000;
export const DEPTH_AMBER_MS = 30_000;
export const DEPTH_STALE_MS = 30_000; // a quote's book stamp older than this is stale
export const BOT_FILE_STALE_MS = 60_000; // 2x the bot writer's 30 s interval

// ---- Next server (this process's quote store) -------------------------------------------------

export type NextSource = "websocket" | "none" | "unknown";

export interface NextDepth {
  quoteCount: number | null;
  latestFeedTs: number | null; // epoch ms: newest WebSocket book frame in this process
  deltaMs: number | null; // serverClockMs - latestFeedTs
  staleCount: number | null; // quotes whose book stamp is older than DEPTH_STALE_MS
  source: NextSource;
}

export function computeNextDepth(quotes: ReadonlyArray<{ depthFeedTs: number | null }>, now: number): NextDepth {
  const stamps = quotes
    .map((q) => q.depthFeedTs)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  const latestFeedTs = stamps.length > 0 ? Math.max(...stamps) : null;
  return {
    quoteCount: quotes.length,
    latestFeedTs,
    deltaMs: latestFeedTs === null ? null : now - latestFeedTs,
    staleCount: stamps.filter((t) => now - t > DEPTH_STALE_MS).length,
    source: latestFeedTs === null ? "none" : "websocket",
  };
}

export function unknownNextDepth(): NextDepth {
  return { quoteCount: null, latestFeedTs: null, deltaMs: null, staleCount: null, source: "unknown" };
}

// ---- Bot process (written to a file by the bot's own loop) ------------------------------------

// "missing": no file (writer not deployed or bot not running). "stale": file older than BOT_FILE_STALE_MS.
// "unknown": file unreadable or malformed, or written in the future (fail-closed).
export type BotSource = "websocket" | "none" | "missing" | "stale" | "unknown";

export interface BotDepth {
  quoteCount: number | null;
  latestFeedTs: number | null;
  deltaMs: number | null;
  source: BotSource;
  writtenAt: number | null; // epoch ms, from the file
  ageMs: number | null; // serverClockMs - writtenAt
}

// What the loader found on disk. The loader does the IO; this type keeps the rules pure and testable.
export type BotFileRead =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "data"; raw: unknown };

export function unknownBotDepth(): BotDepth {
  return { quoteCount: null, latestFeedTs: null, deltaMs: null, source: "unknown", writtenAt: null, ageMs: null };
}

const MISSING_BOT: BotDepth = { quoteCount: null, latestFeedTs: null, deltaMs: null, source: "missing", writtenAt: null, ageMs: null };

function parseBotRecord(raw: unknown): { writtenAt: number; quoteCount: number; latestFeedTs: number | null; source: "websocket" | "none" } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const writtenAt = r.writtenAt;
  const quoteCount = r.quoteCount;
  const latestFeedTs = r.latestFeedTs;
  if (typeof writtenAt !== "number" || !Number.isFinite(writtenAt)) return null;
  if (typeof quoteCount !== "number" || !Number.isFinite(quoteCount) || quoteCount < 0) return null;
  if (latestFeedTs !== null && (typeof latestFeedTs !== "number" || !Number.isFinite(latestFeedTs))) return null;
  if (r.source !== "websocket" && r.source !== "none") return null;
  return { writtenAt, quoteCount, latestFeedTs, source: r.source };
}

export function botDepthFrom(read: BotFileRead, now: number): BotDepth {
  if (read.kind === "missing") return MISSING_BOT;
  if (read.kind === "unreadable") return unknownBotDepth();
  const rec = parseBotRecord(read.raw);
  if (!rec) return unknownBotDepth();
  const ageMs = now - rec.writtenAt;
  if (ageMs < 0) return unknownBotDepth(); // written in the future: clock disagreement, cannot vouch
  const deltaMs = rec.latestFeedTs === null ? null : now - rec.latestFeedTs;
  // Never report websocket for a stale file: the writer may have died with its last frame still in it.
  const source: BotSource = ageMs > BOT_FILE_STALE_MS ? "stale" : rec.source;
  return { quoteCount: rec.quoteCount, latestFeedTs: rec.latestFeedTs, deltaMs, source, writtenAt: rec.writtenAt, ageMs };
}

// ---- Combined block returned by /api/overview/summary --------------------------------------------

export interface DepthHealth {
  serverClockMs: number;
  next: NextDepth;
  bot: BotDepth;
}

export function unknownDepthHealth(now: number): DepthHealth {
  return { serverClockMs: now, next: unknownNextDepth(), bot: unknownBotDepth() };
}

// ---- Indicator colour, one rule for both blocks --------------------------------------------------

export type IndicatorTone = "green" | "amber" | "red" | "grey";

// Green: websocket and deltaMs < 5000. Amber: websocket and 5000 <= deltaMs < 30000.
// Grey: missing (writer not deployed). Red: everything else (none, stale, unknown, or deltaMs >= 30000).
export function indicatorTone(source: NextSource | BotSource, deltaMs: number | null): IndicatorTone {
  if (source === "missing") return "grey";
  if (source !== "websocket" || deltaMs === null) return "red";
  if (deltaMs < DEPTH_GREEN_MS) return "green";
  return deltaMs < DEPTH_AMBER_MS ? "amber" : "red";
}
