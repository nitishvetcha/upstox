// Verdict line on the /scan candidate cards and on the shared VerdictLine used by /opportunities. Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { CandidateCard, CandidateRow, VerdictLine } from "./CandidateViews.tsx";
import { toGraded, type RawCandidate } from "../../lib/recommendations/candidates.ts";
import { actionVerdict, type VerdictInput } from "../../lib/recommendations/actionVerdict.ts";
// These cards test the Exec-V1 BUY path, which is off live by default (actionVerdict.ts).
process.env.EXEC_V1_REAL_MONEY ??= "on";

const raw = (over: Partial<RawCandidate> = {}): RawCandidate => ({
  id: "c1", symbol: "NIFTY", strike: 24500, optionType: "CE", lane: "exec-v1.2", entry: 120, stop: 104, t1: 140,
  grade: "A+", entry_spread_pct: 0.8, entry_quote_age_ms: 1_200, ...over,
});

test("a Prime A+ card with no live price or lot size waits, it never reads BUY", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw())} lockedOut={false} />);
  assert.match(html, /data-verdict="NO_LIVE_PRICE"/);
  assert.match(html, /NOT ACTIONABLE · WAIT \(NO LIVE PRICE\)/);
  assert.doesNotMatch(html, /BUY \(1 LOT\)/);
});

test("the verdict line is the first element of the card, above the grades", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw())} lockedOut={false} />);
  assert.ok(html.indexOf("data-verdict") < html.indexOf("NIFTY 24500 CE"), "verdict before the header");
});

test("a Rejected fill blocks the card at any conviction", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ grade: "A+", entry_spread_pct: 4 }))} lockedOut={false} />);
  assert.match(html, /DO NOT BUY · BLOCKED/);
});

test("a tripped daily lockout blocks even a Prime A+ card", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw())} lockedOut={true} />);
  assert.match(html, /DO NOT BUY · BLOCKED/);
});

test("a Standard fill waits for spread and quote freshness", () => {
  const html = renderToStaticMarkup(<CandidateRow c={toGraded(raw({ entry_spread_pct: 2.0 }))} lockedOut={false} />);
  assert.match(html, /NOT ACTIONABLE · WAIT \(SPREAD \/ QUOTE\)/);
});

test("a B conviction with a Prime fill is skipped", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ grade: "B" }))} lockedOut={false} />);
  assert.match(html, /NOT ACTIONABLE · SKIP \(LOW CONVICTION\)/);
});

test("VerdictLine renders all six states the verdict can produce", () => {
  const base: VerdictInput = { lane: "EXEC_V1", underlying: "NIFTY", conviction: "A+", fill: "Prime", ltp: 100, maxEntry: 110, lockedOut: false };
  const cases: Array<[Partial<VerdictInput>, string]> = [
    [{}, "ACTIONABLE · BUY (1 LOT)"],
    [{ ltp: 120 }, "WAIT (ABOVE MAX ENTRY)"],
    [{ fill: "Standard" }, "WAIT (SPREAD / QUOTE)"],
    [{ conviction: "C" }, "SKIP (LOW CONVICTION)"],
    [{ fill: "Rejected" }, "DO NOT BUY · BLOCKED"],
    [{ lane: "CANDLE_5M" }, "PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY"],
  ];
  for (const [over, expected] of cases) {
    const html = renderToStaticMarkup(<VerdictLine verdict={actionVerdict({ ...base, ...over })} />);
    assert.ok(html.includes(expected), `expected "${expected}" in ${html}`);
  }
});

// /scan with a live quote: the lot gives Max Entry (entry 120, stop 104, T1 140, NIFTY lot 65 → ceiling well above 100).
test("a Prime A+ /scan card with a live LTP under Max Entry reads BUY (1 LOT) and shows the ceiling", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ lotSize: 65, liveLtp: 100 }))} lockedOut={false} />);
  assert.match(html, /data-verdict="BUY"/);
  assert.match(html, /BUY \(1 LOT\)/);
  assert.match(html, /Max entry<\/dt><dd>\d+\.\d{2}<\/dd>/);
});

test("a live LTP above Max Entry reads WAIT (ABOVE MAX ENTRY), never BUY", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ lotSize: 65, liveLtp: 500 }))} lockedOut={false} />);
  assert.match(html, /data-verdict="ABOVE_MAX_ENTRY"/);
  assert.doesNotMatch(html, /BUY \(1 LOT\)/);
});

test("a live LTP with no lot size stays NO LIVE PRICE: no ceiling means no BUY", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ lotSize: null, liveLtp: 100 }))} lockedOut={false} />);
  assert.match(html, /data-verdict="NO_LIVE_PRICE"/);
});

test("the scan card shows a one-line rationale with spread, quote age, fill and post-tax R:R", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ lotSize: 65 }))} lockedOut={false} />);
  assert.match(html, /Rationale: A\+ setup · trend n\/a · RVOL n\/a · DTE n\/a · spread 0\.80% · quote 1\.2s \(Prime fill\) · post-tax R:R \d\.\d{2}/);
});

test("the rationale reads post-tax R:R n/a without a lot size, and DTE from the expiry", () => {
  const html = renderToStaticMarkup(<CandidateCard c={toGraded(raw({ expiry: "2000-01-01" }))} lockedOut={false} />);
  assert.match(html, /DTE 0 · spread/);
  assert.match(html, /post-tax R:R n\/a/);
});
