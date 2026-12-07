// Daily heartbeat scheduler: each slot is sent once per IST date, never on a weekend, and never once per minute of its window.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dueHeartbeatSlot, dueMonthlyPick, recordHeartbeatSent } from "../../scripts/lib/heartbeatSchedule.mjs";

// IST calendar: 2026-12-03 is a Thursday, 2026-12-04 a Friday, 2026-12-05 a Saturday, 2026-12-06 a Sunday.
const THU = "2026-12-03";
const FRI = "2026-12-04";
const SAT = "2026-12-05";
const SUN = "2026-12-06";
const ist = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+05:30`);
const hhmm = (minuteOfDay: number) => `${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`;

describe("daily heartbeat schedule", () => {
  it("fires the 09:10 token check at the first tick of its window, and not after it", () => {
    assert.equal(dueHeartbeatSlot(ist(THU, "09:09"), new Set()), null);
    assert.deepEqual(dueHeartbeatSlot(ist(THU, "09:10"), new Set()), { slot: "TOKEN_CHECK", key: `TOKEN_CHECK|${THU}`, ymd: THU });
    assert.equal(dueHeartbeatSlot(ist(THU, "09:20"), new Set()), null, "the window ends at 09:19");
  });

  it("fires the EOD summary from 15:45 IST, after the close, and a missed 15:45 tick still fires at 15:47", () => {
    assert.equal(dueHeartbeatSlot(ist(THU, "15:44"), new Set()), null, "no summary before the EOD reconciliation");
    assert.equal(dueHeartbeatSlot(ist(THU, "15:47"), new Set())?.slot, "EOD_SUMMARY");
    assert.equal(dueHeartbeatSlot(ist(THU, "15:50"), new Set()), null);
  });

  it("sends each slot once per IST date across a full trading day of one-minute ticks", () => {
    const sent = new Set<string>();
    const sends: string[] = [];
    for (let m = 9 * 60; m < 17 * 60; m++) {
      const due = dueHeartbeatSlot(ist(THU, hhmm(m)), sent);
      if (due) {
        sends.push(due.slot);
        recordHeartbeatSent(sent, due);
      }
    }
    assert.deepEqual(sends, ["TOKEN_CHECK", "EOD_SUMMARY"], "two sends a day, not one per minute of each window");
  });

  it("fires again on the next trading day, and forgets the earlier date", () => {
    const sent = recordHeartbeatSent(new Set<string>(), { slot: "EOD_SUMMARY", key: `EOD_SUMMARY|${THU}`, ymd: THU });
    assert.equal(dueHeartbeatSlot(ist(THU, "15:46"), sent), null, "already sent this date");
    const friday = dueHeartbeatSlot(ist(FRI, "15:46"), sent);
    assert.equal(friday?.key, `EOD_SUMMARY|${FRI}`);
    recordHeartbeatSent(sent, friday!);
    assert.deepEqual([...sent], [`EOD_SUMMARY|${FRI}`], "yesterday's key is pruned, so the set stays at one day");
  });

  it("never fires on a weekend", () => {
    assert.equal(dueHeartbeatSlot(ist(SAT, "15:46"), new Set()), null);
    assert.equal(dueHeartbeatSlot(ist(SUN, "09:12"), new Set()), null);
  });
});

describe("monthly mutual fund pick tick", () => {
  it("is due once per weekday at 09:30 to 09:39 IST, and not on a weekend", () => {
    assert.deepEqual(dueMonthlyPick(ist(THU, "09:30"), new Set()), { slot: "MONTHLY_MF_PICK", key: `MONTHLY_MF_PICK|${THU}`, ymd: THU });
    assert.equal(dueMonthlyPick(ist(THU, "09:29"), new Set()), null);
    assert.equal(dueMonthlyPick(ist(THU, "09:40"), new Set()), null);
    assert.equal(dueMonthlyPick(ist(SAT, "09:35"), new Set()), null);
  });

  it("is not due again once its key is recorded for the day", () => {
    const sent = recordHeartbeatSent(new Set(), dueMonthlyPick(ist(FRI, "09:31"), new Set()));
    assert.equal(dueMonthlyPick(ist(FRI, "09:35"), sent), null);
  });
});
