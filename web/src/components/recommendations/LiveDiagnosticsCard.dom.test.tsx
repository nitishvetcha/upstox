// Snapshot test for the Live Diagnostics card (green, amber, red). Run with: npm run test:dom
// Snapshots live in __snapshots__/. Regenerate with UPDATE_SNAPSHOTS=1 only after reviewing the diff.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveDiagnosticsCard, DIAGNOSTICS_LEGEND } from "./LiveDiagnosticsCard.tsx";
import type { DepthHealth } from "../../lib/overview/depthHealthCore.ts";

const NOW = Date.UTC(2026, 11, 11, 4, 20, 0); // 09:50 IST on 2026-12-11
const SNAP_DIR = fileURLToPath(new URL("./__snapshots__/", import.meta.url));

const state = (deltaMs: number): DepthHealth => ({
  quoteCount: 214,
  latestFeedTs: NOW - deltaMs,
  serverClockMs: NOW,
  deltaMs,
  staleCount: 3,
  source: "websocket",
});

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

test("green: depth flowing (deltaMs < 5000)", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={state(1_200)} />);
  assert.ok(html.includes('data-tone="green"'));
  assert.ok(html.includes("source=websocket"));
  assertSnapshot("LiveDiagnosticsCard.green", html);
});

test("amber: depth lagging (5000 <= deltaMs < 30000)", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={state(12_000)} />);
  assert.ok(html.includes('data-tone="amber"'));
  assertSnapshot("LiveDiagnosticsCard.amber", html);
});

test("red: depth silent (deltaMs >= 30000)", () => {
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={state(45_000)} />);
  assert.ok(html.includes('data-tone="red"'));
  assertSnapshot("LiveDiagnosticsCard.red", html);
});

test("red with source=none: no feed frames, every value shows a dash", () => {
  const none: DepthHealth = { quoteCount: 0, latestFeedTs: null, serverClockMs: NOW, deltaMs: null, staleCount: 0, source: "none" };
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={none} />);
  assert.ok(html.includes('data-tone="red"'));
  assert.ok(html.includes("source=none"));
  assert.ok(html.includes("—"));
});

test("unknown reading is red and never claims a feed", () => {
  const unknown: DepthHealth = { quoteCount: null, latestFeedTs: null, serverClockMs: null, deltaMs: null, staleCount: null, source: "unknown" };
  const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={unknown} />);
  assert.ok(html.includes('data-tone="red"'));
  assert.ok(html.includes("source=unknown"));
  assert.ok(html.includes('data-source="unknown"'));
  assert.ok(!html.includes('data-source="websocket"'));
});

test("legend is the E2E acceptance line, on every state", () => {
  assert.equal(DIAGNOSTICS_LEGEND, "Tomorrow's E2E check: this card must show source=websocket and deltaMs < 5000");
  for (const d of [1_200, 12_000, 45_000]) {
    const html = renderToStaticMarkup(<LiveDiagnosticsCard initial={state(d)} />);
    assert.ok(html.includes("E2E check"), "legend present");
  }
});
