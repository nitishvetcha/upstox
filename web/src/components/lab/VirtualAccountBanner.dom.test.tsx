import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { VirtualAccountBanner, VIRTUAL_ACCOUNT_HEADER } from "./VirtualAccountBanner.tsx";
import type { VirtualAccount } from "../../lib/execution/virtualAccount.ts";

const base: VirtualAccount = {
  startingCapital: 300_000,
  availableCash: 295_800,
  lockedPremium: 1_000,
  realizedNet: -3_000,
  unrealizedNet: -200,
  lockout: { lockedOut: false, dayR: -1, dayRs: -1_000, headroomR: 1, headroomRs: 4_000, reasons: [] },
};

describe("VirtualAccountBanner", () => {
  it("shows the fake-money header on every render", () => {
    const html = renderToStaticMarkup(<VirtualAccountBanner account={base} />);
    assert.ok(html.includes(VIRTUAL_ACCOUNT_HEADER));
    assert.equal(VIRTUAL_ACCOUNT_HEADER, "SIMULATED PAPER ACCOUNT (FAKE MONEY · NO BROKER ORDERS)");
  });

  it("shows starting capital, available cash, locked premium and the net figures", () => {
    const html = renderToStaticMarkup(<VirtualAccountBanner account={base} />);
    assert.ok(html.includes("₹3,00,000"), "starting capital");
    assert.ok(html.includes("₹2,95,800"), "available cash");
    assert.ok(html.includes("₹1,000"), "locked premium");
    assert.ok(html.includes("-₹3,000"), "realized net");
    assert.ok(html.includes("-₹200"), "unrealized net");
  });

  it("reads Open with headroom when the daily lockout is not hit", () => {
    const html = renderToStaticMarkup(<VirtualAccountBanner account={base} />);
    assert.ok(html.includes("Open · headroom 1.00R / +₹4,000"));
    assert.ok(!html.includes("LOCKED OUT"));
  });

  it("reads LOCKED OUT with the reasons when the lockout is hit", () => {
    const locked: VirtualAccount = {
      ...base,
      lockout: { lockedOut: true, dayR: -2.5, dayRs: -5_200, headroomR: -0.5, headroomRs: -200, reasons: ["daily loss -2.50R reached the -2R lockout"] },
    };
    const html = renderToStaticMarkup(<VirtualAccountBanner account={locked} />);
    assert.ok(html.includes("LOCKED OUT · daily loss -2.50R reached the -2R lockout"));
  });

  it("says the account is separate when no single profile is selected", () => {
    const html = renderToStaticMarkup(<VirtualAccountBanner account={null} />);
    assert.ok(html.includes(VIRTUAL_ACCOUNT_HEADER));
    assert.ok(html.includes("Separate accounts"));
    assert.ok(!html.includes("Locked premium"));
  });
});
