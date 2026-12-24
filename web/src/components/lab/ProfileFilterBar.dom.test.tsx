// Component test for the Strategy profile filter: the primary links, then the research links, each pointing at its view, with the active one marked.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const vc = new VirtualConsole();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/opportunities", virtualConsole: vc });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.self = dom.window; // next/link's idle-callback helper reads the global `self`
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { ProfileFilterBar } = await import("./ProfileFilterBar.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

test("the profile filter links each view and marks the active one", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ProfileFilterBar, { basePath: "/opportunities", active: "lab-scalp-2m" }));
  });
  const links = Array.from(container.querySelectorAll("a")) as HTMLAnchorElement[];
  assert.deepEqual(links.map((a) => a.textContent), ["All Active", "Exec-V1", "Option Runner Lab", "Focused NIFTY ORB", "NIFTY Confluence", "5m Candle Lab", "5m Trend Pullback Lab", "Stocks Intraday Lab"]);
  assert.deepEqual(links.map((a) => a.getAttribute("href")), [
    "/opportunities?profile=all",
    "/opportunities?profile=exec-v1",
    "/opportunities?profile=lab-options-runner",
    "/opportunities?profile=lab-focused-nifty-orb",
    "/opportunities?profile=lab-nifty-confluence",
    "/opportunities?profile=lab-candle-5m",
    "/opportunities?profile=lab-scalp-2m",
    "/opportunities?profile=lab-stocks-intraday",
  ]);
  assert.deepEqual(links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent), ["5m Trend Pullback Lab"]);
  assert.equal(container.querySelector("details")?.hasAttribute("open"), true, "research group opens when a research lane is active");
  await act(async () => root.unmount());
});
