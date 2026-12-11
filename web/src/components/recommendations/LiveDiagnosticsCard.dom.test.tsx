// Snapshot tests for the Live Diagnostics card (Next and Bot indicators). Run with: npm run test:dom
// Snapshots live in __snapshots__/. Regenerate with UPDATE_SNAPSHOTS=1 only after reviewing the diff.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveDiagnosticsCard, DIAGNOSTICS_LEGEND } from "./LiveDiagnosticsCard.tsx";
import type { BotDepth, DepthHealth, NextDepth } from "../../lib/overview/depthHealthCore.ts";

const NOW = Date.UTC(2026, 11, 11, 4, 20, 0); // 09:50 IST on 2026-12-11
const SNAP_DIR = fileURLToPath(new URL("./__snapshots__/", import.meta.url));

const nextGreen: NextDepth = { quoteCount: 214, latestFeedTs: NOW - 1_200, deltaMs: 1_200, staleCount: 0, source: "websocket" };
const nextRed: NextDepth = { quoteCount: 0, latestFeedTs: null, deltaMs: null, staleCount: 0, source: "none" };
const botGreen: BotDepth = { quoteCount: 180, latestFeedTs: NOW - 2_000, deltaMs: 2_000, source: "websocket", writtenAt: NOW - 3_000, ageMs: 3_000 };
const botMissing: BotDepth = { quoteCount: null, latestFeedTs: null, deltaMs: null, source: "missing", writtenAt: null, ageMs: null };
const botStale: BotDepth = { quoteCount: 180, latestFeedTs: NOW - 90_000, deltaMs: 90_000, source: "stale", writtenAt: NOW - 90_000, ageMs: 90_000 };

const health = (next: NextDepth, bot: BotDepth): DepthHealth => ({ serverClockMs: NOW, next, bot });

function assertSnapshot(name: string, html: string) {
  const file = `${SNAP_DIR}${name}.html`;
  const actual = `${html}\n`;
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    mkdirSync(SNAP_DIR, { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  assert.ok(existsSync(file), `missing snapshot ${file}; run with UPDATE_SNAPSHOTS=1 after reviewing`);
  assert.equal(actual, readFileSync(file, "utf8"), `snapshot ${name} changed`);
}

test("next green, bot green", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={health(nextGreen, botGreen)} />);
  assert.ok(html.includes('data-next-tone="green"'));
  assert.ok(html.includes('data-bot-tone="green"'));
  assertSnapshot("LiveDiagnosticsCard.next-green-bot-green", html);
});

test("next red (source none), bot green", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={health(nextRed, botGreen)} />);
  assert.ok(html.includes('data-next-tone="red"'));
  assert.ok(html.includes('data-bot-tone="green"'));
  assertSnapshot("LiveDiagnosticsCard.next-red-bot-green", html);
});

test("next green, bot missing: bot is grey and says the writer is not deployed", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={health(nextGreen, botMissing)} />);
  assert.ok(html.includes('data-bot-tone="grey"'));
  assert.ok(html.includes("No bot depth file"));
  assertSnapshot("LiveDiagnosticsCard.next-green-bot-missing", html);
});

test("next green, bot stale: bot is red, never green", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={health(nextGreen, botStale)} />);
  assert.ok(html.includes('data-bot-tone="red"'));
  assert.ok(!html.includes('data-bot-tone="green"'));
  assertSnapshot("LiveDiagnosticsCard.next-green-bot-stale", html);
});

test("legend is the E2E rule, on every state", () => {
  assert.equal(
    DIAGNOSTICS_LEGEND,
    "Tomorrow's E2E: both Next and Bot must be green to ship v1.2. If Bot is grey, Session A's bot writer hasn't deployed - fall back to grep.",
  );
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={health(nextGreen, botMissing)} />);
  assert.ok(html.includes("E2E: both Next and Bot"));
});
