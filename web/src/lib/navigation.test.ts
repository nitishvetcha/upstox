// Sidebar routes: the daily workflow comes first in a fixed order, no href is listed twice, and every page or
// dashboard section stays reachable from the menu. Pure data, so it runs in the unit suite.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ADVANCED_NAV, PRIMARY_NAV, isAdvancedRoute } from "./navigation.ts";
import { SECTIONS } from "./sections.ts";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app");
// Auth pages are reached by redirect, not from the menu.
const NOT_IN_MENU = new Set(["/login", "/change-pin"]);

// Static page routes under src/app. Route groups such as (dashboard) add no segment; [section] is served by SECTIONS.
function pageRoutes(dir: string, prefix = ""): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      if (entry.name === "api" || entry.name.startsWith("[")) return [];
      return pageRoutes(path.join(dir, entry.name), entry.name.startsWith("(") ? prefix : `${prefix}/${entry.name}`);
    }
    return entry.name === "page.tsx" ? [prefix || "/"] : [];
  });
}

test("the daily workflow comes first, in a fixed order", () => {
  assert.deepEqual(PRIMARY_NAV.map((item) => item.href), [
    "/", "/opportunities", "/paper-trading", "/opportunity-journal", "/readiness", "/long-term", "/mutual-funds", "/saved-picks", "/settings",
  ]);
});

test("no href appears twice across the two menus", () => {
  const hrefs = [...PRIMARY_NAV, ...ADVANCED_NAV].map((item) => item.href);
  assert.equal(new Set(hrefs).size, hrefs.length);
});

test("every page route and dashboard section is reachable from the menu", () => {
  const menu = new Set([...PRIMARY_NAV, ...ADVANCED_NAV].map((item) => item.href));
  const sectionRoutes = SECTIONS.filter((section) => section.slug !== "").map((section) => `/${section.slug}`);
  const routes = [...pageRoutes(APP), ...sectionRoutes].filter((route) => !NOT_IN_MENU.has(route));
  assert.ok(routes.length > 0, "the route scan found pages");
  assert.deepEqual(routes.filter((route) => !menu.has(route)), []);
});

test("the Advanced drawer opens only for its own routes", () => {
  assert.equal(isAdvancedRoute("/market"), true);
  assert.equal(isAdvancedRoute("/opportunities"), false);
  assert.equal(isAdvancedRoute(null), false);
  assert.equal(isAdvancedRoute(undefined), false);
});
