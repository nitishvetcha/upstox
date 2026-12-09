// project-audit-visual.html (repo root): a static audit page. This checks its structure and that its readiness
// badges use only the four known statuses, so a broken edit to the page is caught.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const PAGE = path.resolve(process.cwd(), "..", "project-audit-visual.html");

test("project-audit-visual.html is a complete page with P0, P1 and P2 roadmap sections", () => {
  const html = fs.readFileSync(PAGE, "utf8");
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<\/html>\s*$/);
  for (const section of ["P0: safety", "P1: missing core logic", "P2: UI display"]) {
    assert.ok(html.includes(section), `roadmap section "${section}" present`);
  }
});

test("project-audit-visual.html uses only the known readiness statuses in its inventory", () => {
  const html = fs.readFileSync(PAGE, "utf8");
  const rows = html.match(/\["web\/[^\]]*?", "[^"]*", "([^"]*)"/g) ?? [];
  assert.ok(rows.length > 20, `inventory rows found: ${rows.length}`);
  for (const row of rows) {
    const status = /", "[^"]*", "([^"]*)"$/.exec(row)?.[1];
    assert.ok(["Ready", "Partial", "Missing", "NA"].includes(status ?? ""), `unknown status in: ${row}`);
  }
});
