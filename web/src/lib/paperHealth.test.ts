import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { breakerLine, grossToNetText, persistenceLine } from "./paperHealth.ts";

describe("persistenceLine", () => {
  it("warns about an ephemeral disk when DATABASE_URL is not set", () => {
    const line = persistenceLine({ cloudConfigured: false, issue: null, restoreBlock: null });
    assert.equal(line.tone, "bad");
    assert.match(line.text, /Ephemeral disk warning/);
    assert.match(line.text, /DATABASE_URL is not set/);
  });

  it("reports the last checkpoint problem in words, not as a code", () => {
    const line = persistenceLine({ cloudConfigured: true, issue: "AUTH_FAILED", restoreBlock: null });
    assert.equal(line.tone, "bad");
    assert.match(line.text, /Cloud checkpoint problem: auth failed/);
  });

  it("shows a blocked restore as the reason new trades are refused", () => {
    const reason = "paper state has not been restored from the cloud yet; new trades are refused until the first restore";
    assert.deepEqual(persistenceLine({ cloudConfigured: true, issue: null, restoreBlock: reason }), { tone: "bad", text: reason });
  });

  it("is ok only when cloud is configured, nothing is blocked and no error is recorded", () => {
    assert.equal(persistenceLine({ cloudConfigured: true, issue: null, restoreBlock: null }).tone, "ok");
  });
});

describe("breakerLine", () => {
  it("is ok when the breaker is normal and trades are allowed", () => {
    const line = breakerLine({ status: "NORMAL", isTradeAllowed: true, activeReasons: [] }, "Exec-V1 breaker");
    assert.deepEqual(line, { tone: "ok", text: "Exec-V1 breaker: circuit breaker normal, new trades allowed." });
  });

  it("names the status and its reasons when trades are paused", () => {
    const line = breakerLine({ status: "HEAT_STOP", isTradeAllowed: false, activeReasons: ["2 consecutive losses"] }, "Lab breaker");
    assert.equal(line.tone, "warn");
    assert.match(line.text, /new trades paused \(heat stop\): 2 consecutive losses\./);
  });
});

describe("grossToNetText", () => {
  it("states the reconciliation gross − charges = net in rupees", () => {
    assert.equal(
      grossToNetText({ grossPnL: 1250.4, totalCosts: 480.2, netPnL: 770.2 }),
      "Gross ₹1,250 − charges ₹480 = net ₹770",
    );
  });

  it("renders a loss with a minus sign, not a double negative", () => {
    assert.equal(grossToNetText({ grossPnL: -100, totalCosts: 80, netPnL: -180 }), "Gross −₹100 − charges ₹80 = net −₹180");
  });
});
