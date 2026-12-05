// Sidebar: the route-aware nav lists the daily workflow, marks the current page, and opens Advanced only on its own routes.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarNav } from "./Sidebar.tsx";
import { PRIMARY_NAV } from "../lib/navigation.ts";

function render(path: string): Document {
  const html = renderToStaticMarkup(React.createElement(SidebarNav, { path }));
  return new JSDOM(html).window.document;
}

test("the daily workflow is listed first and the current page is marked", () => {
  const doc = render("/opportunities");
  const hrefs = Array.from(doc.querySelectorAll("nav a")).map((a) => a.getAttribute("href"));
  assert.deepEqual(hrefs.slice(0, PRIMARY_NAV.length), PRIMARY_NAV.map((item) => item.href));
  const current = doc.querySelectorAll('[aria-current="page"]');
  assert.equal(current.length, 1);
  assert.equal(current[0].getAttribute("href"), "/opportunities");
});

test("the Advanced drawer is closed on a daily page and open on an advanced one", () => {
  assert.equal(render("/opportunities").querySelector("details")?.hasAttribute("open"), false);
  const advanced = render("/market");
  assert.equal(advanced.querySelector("details")?.hasAttribute("open"), true);
  assert.equal(advanced.querySelector('[aria-current="page"]')?.getAttribute("href"), "/market");
});
