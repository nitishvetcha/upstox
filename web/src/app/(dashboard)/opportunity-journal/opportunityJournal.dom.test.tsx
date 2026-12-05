// Opportunity journal: a server render with no records, and with one legacy record, shows no NaN, undefined, null or Infinity.
// Run with: npm run test:dom
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";

// The journal reads four stores. Each one points at an empty temp folder, so the render never touches real data.
const STORE_ENV = ["PAPER_OPPORTUNITY_DIR", "MONITOR_LOG_DIR", "SESSION_EVIDENCE_DIR", "COLLECTION_LOG_DIR"];

describe("opportunity journal render", () => {
  const root = path.join(process.cwd(), ".test-data", `journal-${randomUUID()}`);
  const previous = new Map<string, string | undefined>();

  before(() => {
    for (const key of STORE_ENV) {
      const dir = path.join(root, key.toLowerCase());
      previous.set(key, process.env[key]);
      process.env[key] = dir;
      fs.mkdirSync(dir, { recursive: true });
    }
  });

  after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function renderJournal(): Promise<string> {
    const { default: Page } = await import("./page.tsx");
    return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  }

  it("renders with no records and no stray placeholder text", async () => {
    const html = await renderJournal();
    assert.match(html, /journal/i);
    assert.doesNotMatch(html, /NaN|undefined|null|Infinity/);
  });

  it("renders a legacy record that lacks the newer fields without placeholder text", async () => {
    const dir = process.env.PAPER_OPPORTUNITY_DIR as string;
    // The flat store reads only popp_*.json, and a record without provenance counts as genuine only after the fixture cutoff.
    fs.writeFileSync(path.join(dir, "popp_legacy-1.json"), JSON.stringify({
      id: "legacy-1", createdAt: "2026-12-04T04:00:00.000Z", source: "LIVE", underlying: "NIFTY", optionType: "CE", strike: 22000,
      direction: "BULLISH", status: "OPEN", entry: 100, stop: 92, target1: 112, target2: 120, rr: 1.5,
    }));
    const html = await renderJournal();
    assert.match(html, /NIFTY/);
    assert.doesNotMatch(html, /NaN|undefined|null|Infinity/);
  });
});
