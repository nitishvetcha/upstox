import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { HoldingsView } from "./HoldingsView.tsx";
import { parseHoldingsCsv, lotTerms, schemeDrift, HOLDINGS_HEADER } from "../../lib/mutualFunds/holdingsLedger.ts";

const csv = `${HOLDINGS_HEADER.join(",")}\n120503,Parag Parikh Flexi Cap,2024-03-01,100,50000,60\n120504,Beta Fund,2025-01-15,10,5000,40`;

describe("HoldingsView", () => {
  it("shows an LTCG badge for an old lot, an STCG badge with the LTCG date for a new one, and the drift warning", () => {
    const { lots } = parseHoldingsCsv(csv);
    const navs = new Map([[120503, 100], [120504, 50]]);
    const html = renderToStaticMarkup(
      <HoldingsView asOf="2025-06-01" errors={[]} terms={lotTerms(lots, "2025-06-01")} drift={schemeDrift(lots, navs)} />,
    );
    assert.ok(html.includes(">LTCG<"), "old lot is long-term");
    assert.ok(html.includes(">STCG<"), "new lot is short-term");
    assert.ok(html.includes("LTCG from 2026-01-15 (228 days)"));
    assert.ok(html.includes("Parag Parikh Flexi Cap"));
    assert.ok(html.includes("drift +") || html.includes("drift -"), "drift warning when a scheme is outside 5 points");
  });

  it("lists skipped rows as an alert", () => {
    const html = renderToStaticMarkup(
      <HoldingsView asOf="2025-06-01" errors={["line 2: units must be above zero"]} terms={[]} drift={[]} />,
    );
    assert.ok(html.includes('role="alert"'));
    assert.ok(html.includes("Row skipped: line 2: units must be above zero"));
  });

  it("shows NAV unavailable without a warning for a scheme with no NAV", () => {
    const { lots } = parseHoldingsCsv(csv);
    const html = renderToStaticMarkup(
      <HoldingsView asOf="2025-06-01" errors={[]} terms={[]} drift={schemeDrift(lots, new Map([[120503, null], [120504, null]]))} />,
    );
    assert.ok(html.includes("NAV unavailable"));
    assert.ok(!html.includes('role="status"'));
  });
});
