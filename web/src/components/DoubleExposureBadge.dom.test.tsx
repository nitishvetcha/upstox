// One-position-per-index guard badge on /opportunities.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { DoubleExposureBadge, doubleExposureText, DOUBLE_EXPOSURE_TITLE } from "./DoubleExposureBadge.tsx";
import type { ManualTrade } from "@/lib/services/manualTradeLog";

const open = (over: Partial<ManualTrade> = {}): ManualTrade => ({
  id: "m1", underlying: "NIFTY", lane: "EXEC_V1", contract: "NIFTY 26000 CE", lots: 1,
  openedAt: "2026-12-11T04:00:00.000Z", closedAt: null, netPnlRs: null, ...over,
});

describe("DoubleExposureBadge", () => {
  it("warns, naming the open contract, lane and index", () => {
    const html = renderToStaticMarkup(<DoubleExposureBadge open={open()} />);
    assert.match(html, /ALREADY EXPOSED ON THIS INDEX/);
    assert.match(html, /NIFTY 26000 CE/);
    assert.match(html, /1 lot/);
    assert.match(html, /EXEC_V1/);
    assert.match(html, /double your exposure to NIFTY/);
  });

  it("renders nothing when no position is open on the index", () => {
    assert.equal(renderToStaticMarkup(<DoubleExposureBadge open={null} />), "");
    assert.equal(renderToStaticMarkup(<DoubleExposureBadge open={undefined} />), "");
  });

  it("pluralises lots", () => {
    assert.match(doubleExposureText(open({ lots: 2 })), /2 lots/);
    assert.match(doubleExposureText(open({ lots: 1 })), /1 lot\b/);
  });

  it("carries an accessible label", () => {
    const html = renderToStaticMarkup(<DoubleExposureBadge open={open()} />);
    assert.match(html, new RegExp(`aria-label="${DOUBLE_EXPOSURE_TITLE}"`));
    assert.match(html, /role="status"/);
  });

  it("names the Option Runner lane when that is the open position", () => {
    const html = renderToStaticMarkup(<DoubleExposureBadge open={open({ lane: "OPTION_RUNNER", underlying: "BANKNIFTY", contract: "BN 54000 PE" })} />);
    assert.match(html, /OPTION_RUNNER/);
    assert.match(html, /double your exposure to BANKNIFTY/);
  });
});
