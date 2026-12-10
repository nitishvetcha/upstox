// Exec-V1 snapshot audit: a standalone live-collector diagnostic over .data/options-audit/rounds.jsonl.
// Reads the saved rounds only. Reports strikes and contracts evaluated, and pass/reject counts for the liquidity gates, the 5%
// spread ceiling and the IV-percentile caps. Where a gate cannot be measured from the saved fields, it says so.
// Writes .test-data/options-sprint/exec-v1-audit.md. Changes nothing in src/.
import fs from "node:fs";
import path from "node:path";
import { indexVerdict, spreadWithinCeiling, type Round, type Sample } from "../../src/lib/optionsAudit.ts";
import { FILTERS } from "../../src/lib/engine/opportunityEngine.ts";

const ROOT = process.cwd();
const FILE = path.join(ROOT, ".data", "options-audit", "rounds.jsonl");
const OUT = path.join(ROOT, ".test-data", "options-sprint");
const IVP_SINGLE_LEG_MAX = 55; // engine/strategy.ts IV_LONG_OPTION_MAX
const IVP_DEBIT_MAX = 75;      // engine/strategy.ts IV_DEBIT_SPREAD_MAX
const LIVE_MAX_AGE_S = 60;     // optionsAudit.ts LIVE_MAX_AGE_S

type Row = Round & { version?: string; expiry?: string; spot?: number };
const rounds = fs.readFileSync(FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
const samples: { index: string; session: string; expiry: string | undefined; s: Sample }[] = [];
for (const r of rounds) for (const s of r.samples ?? []) samples.push({ index: r.index, session: r.session, expiry: r.expiry, s });

const pctOf = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");
const out: string[] = [];
out.push("# Exec-V1 snapshot audit: .data/options-audit/rounds.jsonl", "");
const sessions = [...new Set(rounds.map((r) => r.session))].sort();
out.push(`Rounds: ${rounds.length} (errored or skipped: ${rounds.filter((r) => r.error || r.skipped).length}). Sessions: ${sessions.join(", ")}.`);
out.push(`Schema versions: ${[...new Set(rounds.map((r) => r.version ?? "none"))].join(", ")}. Expiries seen: ${new Set(rounds.map((r) => r.expiry)).size}.`, "");

// Strikes and contracts evaluated, per index.
out.push("## Strikes and contracts evaluated", "", "| Index | Rounds | Strikes (distinct per session+expiry) | Contracts (CE/PE samples) |", "|---|---:|---:|---:|");
const byIndex = new Map<string, typeof samples>();
for (const x of samples) byIndex.set(x.index, [...(byIndex.get(x.index) ?? []), x]);
let totalStrikes = 0;
for (const [idx, xs] of [...byIndex].sort()) {
  const strikeKeys = new Set(xs.map((x) => `${x.session}|${x.expiry}|${x.s.strike}`));
  totalStrikes += strikeKeys.size;
  out.push(`| ${idx} | ${rounds.filter((r) => r.index === idx).length} | ${strikeKeys.size} | ${xs.length} |`);
}
out.push(`| **All** | **${rounds.length}** | **${totalStrikes}** | **${samples.length}** |`, "");

// Gate counts. Each gate is counted over all contracts sampled.
const total = samples.length;
const count = (pred: (x: (typeof samples)[number]) => boolean) => samples.filter(pred).length;
const liquidPass = count((x) => x.s.liquid);
const livePass = count((x) => x.s.ageS !== null && x.s.ageS <= LIVE_MAX_AGE_S);
const bidAskRecorded = count((x) => x.s.chainBid !== undefined && x.s.chainBid !== null && x.s.chainAsk !== undefined && x.s.chainAsk !== null);
const spreadPass = count((x) => {
  const b = x.s.chainBid, a = x.s.chainAsk;
  return b != null && a != null && x.s.chainLtp > 0 && ((a - b) / x.s.chainLtp) * 100 <= FILTERS.maxSpreadPct;
});
const ivpRecorded = count((x) => x.s.chainIv !== null && x.s.chainIv !== undefined);

out.push("## Gates", "", "| Gate | Rule | Pass | Reject | Not measurable | Note |", "|---|---|---:|---:|---:|---|");
// The fixed rule needs a numeric bid, ask, oi and volume. The saved samples carry none of bid, ask, oi or volume, so every
// contract fails it, and the stored flag (written before the fix, where a missing bid or ask passed) is not a valid liquidity count.
const reapplied = count((x) => spreadWithinCeiling(x.s.chainBid, x.s.chainAsk, x.s.chainLtp) && x.s.chainOi !== undefined && x.s.chainVolume !== undefined && (x.s.chainOi ?? 0) >= FILTERS.minOi && (x.s.chainVolume ?? 0) >= FILTERS.minVolume);
out.push(`| Liquidity flag (stored, pre-fix) | oi ≥ ${FILTERS.minOi}, volume ≥ ${FILTERS.minVolume}, spread ≤ ${FILTERS.maxSpreadPct}%; a missing bid or ask passed | ${liquidPass} (${pctOf(liquidPass, total)}) | ${total - liquidPass} | 0 | Not a valid count: under the old rule a missing bid or ask passed, and every saved sample lacks bid and ask. |`);
out.push(`| Liquidity under the fixed rule (re-applied) | numeric bid, ask, oi, volume; spread ≤ ${FILTERS.maxSpreadPct}% | ${reapplied} | ${total - reapplied} | 0 | Missing bid, ask, oi and volume all fail closed. |`);
out.push(`| 5% spread ceiling | (ask − bid) / LTP ≤ ${FILTERS.maxSpreadPct}% | ${spreadPass} | ${bidAskRecorded - spreadPass} | ${total - bidAskRecorded} | Bid and ask are saved in ${bidAskRecorded} of ${total} samples. The stored flag treats a missing bid or ask as passing, so the flag does not test the spread. |`);
out.push(`| Live quote (age ≤ ${LIVE_MAX_AGE_S}s) | quote age | ${livePass} (${pctOf(livePass, total)}) | ${total - livePass} | 0 | Age is null when no trade time was returned. |`);
out.push(`| IV percentile ≤ ${IVP_SINGLE_LEG_MAX} (single-leg long) | IVP history | 0 | 0 | ${total} | IV percentile is not in the saved rows, and three sessions cannot make a percentile. The engine fails closed on a missing IVP, so under its own rule every single-leg candidate is rejected here. |`);
out.push(`| IV percentile ≤ ${IVP_DEBIT_MAX} (debit spread) | IVP history | 0 | 0 | ${total} | Same as above. |`);
out.push("", `Context only (not a gate): chain IV recorded for ${ivpRecorded} of ${total} contracts.`, "");

// Engine verdict per index, reusing the audit's own logic.
out.push("## Per-index audit verdict (optionsAudit.indexVerdict)", "", "| Index | Verdict | Sessions | Liquid samples | Live share | Price agreement | IV median diff | IV p95 diff | Mapping |", "|---|---|---:|---:|---|---|---:|---:|---|");
for (const idx of [...new Set(rounds.map((r) => r.index))].sort()) {
  const rs = rounds.filter((r) => r.index === idx);
  const v = indexVerdict(rs, null);
  const share = (x: number | null) => (x === null ? "n/a" : `${(100 * x).toFixed(1)}%`);
  out.push(`| ${idx} | ${v.verdict} | ${v.sessionsWithEnoughRounds} | ${v.liquidSamples} | ${share(v.liveShare)} | ${share(v.priceAgreeShare)} | ${v.ivMedianDiff?.toFixed(2) ?? "n/a"} | ${v.ivP95Diff?.toFixed(2) ?? "n/a"} | ${v.mappingPass ? "pass" : "fail"} |`);
}
out.push("", "Note: indexVerdict is the audit's own verdict. It is not an Exec-V1 trade gate. The IV verdict says chain IV is unverified where it disagrees with the fresh-price IV.", "");

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "exec-v1-audit.md"), out.join("\n"));
console.log(out.join("\n"));
