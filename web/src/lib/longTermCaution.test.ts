import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cautionText, upcomingCaution, CAUTION_WINDOW_DAYS } from "./longTermCaution.ts";

const TODAY = "2026-12-10";

describe("long-term caution window", () => {
  it("flags a results date inside the window as RESULTS", () => {
    const c = upcomingCaution([{ name: "Q3 Results", expiryDate: "2026-12-12" }], TODAY);
    assert.deepEqual(c, { kind: "RESULTS", days: 2, name: "Q3 Results", date: "2026-12-12" });
    assert.equal(cautionText(c!), "Caution: results in 2 days");
  });

  it("flags any other action as CORPORATE_ACTION, today included", () => {
    const c = upcomingCaution([{ name: "Dividend", expiryDate: TODAY }], TODAY);
    assert.equal(c?.kind, "CORPORATE_ACTION");
    assert.equal(cautionText(c!), "Caution: Dividend today");
  });

  it("picks the nearest action, and uses singular for one day", () => {
    const c = upcomingCaution([
      { name: "Bonus", expiryDate: "2026-12-20" },
      { name: "Board meeting", expiryDate: "2026-12-11" },
    ], TODAY);
    assert.equal(c?.name, "Board meeting");
    assert.equal(c?.days, 1);
    assert.equal(cautionText(c!), "Caution: results in 1 day");
  });

  it("gives no caution past the window or for a date already gone", () => {
    assert.equal(CAUTION_WINDOW_DAYS, 14);
    assert.equal(upcomingCaution([{ name: "Q3 Results", expiryDate: "2026-12-25" }], TODAY), null, "15 days ahead");
    assert.equal(upcomingCaution([{ name: "Q2 Results", expiryDate: "2026-12-01" }], TODAY), null, "already past");
    assert.equal(upcomingCaution([], TODAY), null);
  });

  it("includes the last day of the window", () => {
    assert.equal(upcomingCaution([{ name: "Dividend", expiryDate: "2026-12-24" }], TODAY)?.days, 14);
  });
});
