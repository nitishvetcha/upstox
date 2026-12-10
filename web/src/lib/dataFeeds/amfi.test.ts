// AMFI NAVAll.txt (8-column layout) and TER row matching.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSchemeName, parseAmfiDate, parseNavAll, pickTerForScheme, type TerRow } from "./amfi.ts";

const NAV_TEXT = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date",
  "",
  "Axis Mutual Fund",
  "122639;INF879O01027;-;Parag Parikh Flexi Cap Fund;Direct Plan;Growth;97.1308;09-Dec-2026",
  "122640;INF879O01035;-;Parag Parikh Flexi Cap Fund;Regular Plan;Growth Option;80.2100;09-Dec-2026",
  "135762;INF846K01WO1;INF846K01WP8;Axis Children's Fund;Direct Plan;IDCW;31.9322;09-Dec-2026",
  "120716;not-an-isin;-;UTI Nifty 50 Index Fund;Direct Plan;Growth;N.A.;09-Dec-2026",
  "120620;INF109K012M7;-;ICICI Prudential Nifty 50 Index Fund;Direct Plan;Cumulative;274.9043;31-Foo-2026",
  "bad;INF109K012M7;-;Broken Code Fund;Direct Plan;Growth;10.0;09-Dec-2026",
  "119063;INF179K01WM1;-;HDFC Nifty 50 Index Fund;Direct Plan;Growth Option;254.1619",
].join("\n");

test("NAVAll 8-column rows parse into scheme, ISIN, plan, option, NAV and date", () => {
  const { rows, skipped } = parseNavAll(NAV_TEXT);
  assert.equal(rows.length, 3, "Parag Parikh Direct and Regular, and the Axis children's fund");
  const pp = rows[0]!;
  assert.deepEqual(pp, {
    code: 122639, isinGrowth: "INF879O01027", isinReinvest: null, name: "Parag Parikh Flexi Cap Fund",
    plan: "DIRECT", option: "Growth", nav: 97.1308, navDate: "2026-12-09",
  });
  assert.equal(rows[1]!.plan, "REGULAR");
  assert.equal(rows[2]!.isinReinvest, "INF846K01WP8", "a reinvestment ISIN is kept when valid");
});

test("AMC header and blank lines are not schemes and are not counted as skipped", () => {
  const { skipped } = parseNavAll(NAV_TEXT);
  // Four malformed lines: NAV "N.A.", a bad date, a bad scheme code, and a line with too few columns.
  assert.equal(skipped, 4);
});

test("an invalid ISIN is dropped to null, not used, and the row itself is kept", () => {
  const { rows } = parseNavAll("120716;not-an-isin;-;UTI Nifty 50 Index Fund;Direct Plan;Growth;182.9056;09-Dec-2026");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.isinGrowth, null);
});

test("AMFI dates parse, and anything else is rejected", () => {
  assert.equal(parseAmfiDate("09-Dec-2026"), "2026-12-09");
  assert.equal(parseAmfiDate("31-Foo-2026"), null);
  assert.equal(parseAmfiDate("2026-12-09"), null);
});

test("a TER row matches a scheme by name regardless of case and punctuation", () => {
  assert.equal(normalizeSchemeName("ICICI Prudential Flexi Cap fund"), normalizeSchemeName("ICICI Prudential Flexi Cap Fund"));
});

const ter = (name: string, d: string, r: string, month = "05-2026", date = "2026-05-01T00:00:00.000Z"): TerRow => ({ Scheme_Name: name, D_TER: d, R_TER: r, Month: month, TER_Date: date });

test("the TER pick returns the Direct and Regular ratios with the disclosure month as YYYY-MM", () => {
  const rows = [ter("Parag Parikh Flexi Cap Fund", "0.6300", "1.5200", "11-2026"), ter("Other Fund", "0.5000", "1.0000")];
  assert.deepEqual(pickTerForScheme(rows, "parag parikh flexi cap fund"), { status: "OK", direct: 0.63, regular: 1.52, month: "2026-11", date: "2026-05-01T00:00:00.000Z" });
});

test("a missing or out-of-range ratio never counts as a TER, and a scheme absent from the month is not found", () => {
  assert.deepEqual(pickTerForScheme([ter("Fund A", "", "1.5")], "Fund A"), { status: "NOT_FOUND" }, "blank Direct TER");
  assert.deepEqual(pickTerForScheme([ter("Fund A", "0.5", "9.0")], "Fund A"), { status: "NOT_FOUND" }, "Regular TER above 5%");
  assert.deepEqual(pickTerForScheme([ter("Fund B", "0.5", "1.0")], "Fund A"), { status: "NOT_FOUND" }, "scheme not in the month");
});

test("the TER in effect is the latest-dated row, since AMFI lists a row per scheme per day", () => {
  const rows = [
    ter("Nippon India Flexi Cap Fund", "0.6400", "1.8200", "12-2026", "2026-12-07T00:00:00.000Z"),
    ter("Nippon India Flexi Cap Fund", "0.6500", "1.8200", "12-2026", "2026-12-09T00:00:00.000Z"),
    ter("Nippon India Flexi Cap Fund", "0.6400", "1.8200", "12-2026", "2026-12-08T00:00:00.000Z"),
  ];
  assert.deepEqual(pickTerForScheme(rows, "Nippon India Flexi Cap Fund"), { status: "OK", direct: 0.65, regular: 1.82, month: "2026-12", date: "2026-12-09T00:00:00.000Z" });
});

test("rows on the same latest date that disagree are ambiguous, so no TER is used", () => {
  const rows = [ter("Fund A", "0.5000", "1.0000", "05-2026", "2026-05-02T00:00:00.000Z"), ter("Fund A", "0.6000", "1.0000", "05-2026", "2026-05-02T00:00:00.000Z")];
  assert.deepEqual(pickTerForScheme(rows, "Fund A"), { status: "AMBIGUOUS" });
});
