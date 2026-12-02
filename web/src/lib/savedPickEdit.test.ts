import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadPicks, updatePickFill, type SavedPick } from "./savedPicks.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-pick-edit-"));
const file = path.join(dir, "picks.json");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function seed(picks: SavedPick[]) {
  fs.writeFileSync(file, JSON.stringify(picks));
}
const swing = (over: Partial<SavedPick> = {}): SavedPick => ({
  id: "swing-1", savedAt: "2026-11-30T10:10:00.000Z", instrument: "BEL", instrumentType: "STOCK", direction: "LONG",
  entry: 300, quantity: 33, stopLoss: 286.5, targets: [333.75], source: "RESEARCH", validation: "NOT_VALIDATED",
  note: "Swing-V1 Mode B (₹10k) · BREAKOUT · Qty 33 · BE ₹320.25. Not a validated signal.", ...over,
});
const custom = (): SavedPick => ({
  id: "custom-1", savedAt: "2026-11-30T10:10:00.000Z", instrument: "TCS", instrumentType: "STOCK", direction: "LONG",
  entry: 3500, quantity: 5, stopLoss: 3400, targets: [3700], source: "RESEARCH", validation: "NOT_VALIDATED", note: "my own plan",
});

describe("editing the entry price of a swing pick", () => {
  beforeEach(() => seed([swing()]));

  it("recalculates stop (same 4.5%), target 1 (+2.5R) and the breakeven trigger (+1.5R) from the new entry", () => {
    const res = updatePickFill(file, "swing-1", { entry: 400 });
    assert.equal(res.ok, true);
    const p = loadPicks(file)[0]!;
    assert.equal(p.entry, 400);
    assert.equal(p.stopLoss, 382, "4.5% below 400");
    assert.deepEqual(p.targets, [445], "400 + 2.5 × 18");
    assert.match(p.note ?? "", /BE ₹427\.00/, "breakeven = 400 + 1.5 × 18");
    assert.equal(p.quantity, 33, "quantity is kept");
  });

  it("keeps the stop percentage the pick was saved with, not the default", () => {
    seed([swing({ entry: 200, stopLoss: 190, targets: [215], note: "Swing-V1 Mode B (₹10k) · BE ₹205.00." })]); // 5% stop
    updatePickFill(file, "swing-1", { entry: 300 });
    assert.equal(loadPicks(file)[0]!.stopLoss, 285, "5% below 300");
  });

  it("an explicit stop from the user overrides the recalculation", () => {
    updatePickFill(file, "swing-1", { entry: 400, stopLoss: 370 });
    const p = loadPicks(file)[0]!;
    assert.equal(p.stopLoss, 370);
    assert.deepEqual(p.targets, [333.75], "the target was not recalculated when the stop was set by hand");
  });

  it("an entry edit below the old stop recalculates a valid stop instead of being refused", () => {
    const res = updatePickFill(file, "swing-1", { entry: 280 });
    assert.equal(res.ok, true, "a stop 4.5% below the new entry is always below it");
    assert.ok(loadPicks(file)[0]!.stopLoss! < 280);
  });
});

describe("editing a custom pick keeps the levels the user typed", () => {
  beforeEach(() => seed([custom()]));

  it("changes only the entry and quantity", () => {
    updatePickFill(file, "custom-1", { entry: 3600 });
    const p = loadPicks(file)[0]!;
    assert.equal(p.entry, 3600);
    assert.equal(p.stopLoss, 3400);
    assert.deepEqual(p.targets, [3700]);
  });
});

describe("entry date: backdating drives the day counter and the 15-day exit", () => {
  beforeEach(() => seed([]));

  it("a backdated custom pick is stored with that buy date as savedAt and entryDate", async () => {
    const { savePick } = await import("./savedPicks.ts");
    const r = savePick(file, { instrument: "TCS", instrumentType: "STOCK", direction: "LONG", entry: 3500, quantity: 5, stopLoss: 3400, targets: [3700], source: "RESEARCH", entryDate: "2026-11-30" } as never, new Date("2026-12-02T05:00:00Z"));
    assert.equal(r.ok, true);
    const p = loadPicks(file)[0]!;
    assert.equal(p.entryDate, "2026-11-30");
    assert.equal(p.savedAt.slice(0, 10), "2026-11-30");
  });

  it("a future entry date is refused", async () => {
    const { savePick } = await import("./savedPicks.ts");
    const r = savePick(file, { instrument: "TCS", instrumentType: "STOCK", direction: "LONG", entry: 3500, quantity: 5, source: "RESEARCH", entryDate: "2026-12-09" } as never, new Date("2026-12-02T05:00:00Z"));
    assert.equal(r.ok, false);
    assert.equal(loadPicks(file).length, 0);
  });

  it("the day counter starts from the entry date, and a swing exit is 15 weekdays after it", async () => {
    const { extractSwingPickMeta } = await import("./savedPickDisplay.ts");
    const pick = swing({ entryDate: "2026-11-30", savedAt: "2026-12-02T03:45:00.000Z" }); // saved Wed, bought Mon
    const meta = extractSwingPickMeta(pick, null, new Date("2026-12-02T05:00:00Z"));
    assert.equal(meta.daysHeld, 3, "Mon, Tue, Wed");
    assert.equal(meta.maxExitDate, "2026-12-21", "15 weekdays after Mon 30 Nov");
  });

  it("an edit to the buy date recalculates the swing max-exit date in the note", () => {
    seed([swing({ note: "Swing-V1 Mode B (₹10k) · BREAKOUT · Max Exit 2026-12-21. Not a validated signal." })]);
    updatePickFill(file, "swing-1", { entryDate: "2026-11-02" });
    const p = loadPicks(file)[0]!;
    assert.equal(p.entryDate, "2026-11-02");
    assert.match(p.note ?? "", /Max Exit 2026-11-23/);
  });
});
