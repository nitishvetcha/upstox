"use client";

import { useEffect, useRef, useState } from "react";
import { grossPnl, longTermBufferPct, recalcLongTermReview } from "@/lib/levelRecalc";
import { cautionText, upcomingCaution, type UpcomingAction } from "@/lib/longTermCaution";
import { istToday } from "@/lib/time";

// Amber badge when a result or corporate action falls within the caution window (longTermCaution.ts).
function CautionBadge({ actions }: { actions: UpcomingAction[] }) {
  const caution = upcomingCaution(actions, istToday(new Date()));
  if (!caution) return null;
  return (
    <span className="mt-1 inline-block rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-amber-300">
      {cautionText(caution)}
    </span>
  );
}
import { entryAction, horizonDisplay, stopLevels, whyBullets, zonePosition } from "@/lib/longTermExplain";

type Horizon = { code: string; label: string; reasons: string[] };
type Pick = {
  symbol: string; score: number; verdict: string; horizon: Horizon;
  technicals: { ltp: number | null; sma50: number | null; sma200: number | null; high52w: number | null; low52w: number | null; atr14: number | null };
  subscores: { fundamentals: number | null; valuation: number | null; technicals: number };
  valuation: {
    pe: number | null; sectorPe: number | null; pb: number | null; sectorPb: number | null; verdict: string;
    // Optional: snapshots saved before repricing carry none of these.
    peRepriced?: number | null; pbRepriced?: number | null; earningsYieldPct?: number | null;
    valuationBasis?: "TTM_EPS_BVPS_AT_LIVE_PRICE" | "REPRICED_AT_CURRENT_PRICE" | "SNAPSHOT_AS_SERVED";
    repricedFrom?: { date: string; close: number } | null;
  };
  fundamentals?: { asOf: string | null; fetchedAt: string | null; source: string } | null;
  plan: { capital: number; qty: number; price: number | null; priceSource?: "LIVE_QUOTE" | "LAST_CLOSE" | "NONE"; deliveryChargesRoundTripEst: number | null; accumulationZone: { low: number; high: number } | null; reviewLevel: number | null; reviewLevelBasis: string | null; reviewDate: string };
  corporateActions: { upcoming: { name: string; expiryDate: string }[] };
  dataQuality: { partial: boolean; missing: string[] };
  proof?: { profitCagr3y: number | null; roe: number | null; roce: number | null; liabToEquity: number | null; multiYear: string; ltpVs200: "ABOVE" | "BELOW" | null; goldenCross: boolean | null; promoterPledgePct?: number | null; pledgeWarning?: boolean };
  // Optional: snapshots saved before the model existed carry none.
  model?: {
    directionLabel: string; horizon: { bucket: string; basis: "TREND_VELOCITY" | "ATR_DISTANCE" | "UNAVAILABLE" };
    targets: { conservative: number; base: number; invalidation: number; expectedMovePct: number } | null;
    basis: string;
  } | null;
};
type Snapshot = { weekKey: string; generatedAt: string; status: string; screened: number; stage1Passed: number; evaluated: number; picks: Pick[] } | null;
type Holding = {
  id: string; symbol: string; savedAt: string; entryDate: string; entryPrice: number; quantity: number;
  horizonLabel: string; buyZone: { low: number; high: number } | null;
  reviewLevel: number | null; reviewLevelBasis: string | null; reviewBufferFraction: number | null; reviewDate: string;
  ltp: number | null; grossPnl: number | null; deliveryChargesEst: number | null; netPnl: number | null;
};

const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const inr = (n: number | null) => (n == null ? "—" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
const verdictTone = (v: string) =>
  v === "CORE_ACCUMULATE" ? "border-emerald-500/50 text-emerald-300" : v === "ACCUMULATE_ON_DIPS" ? "border-sky-500/50 text-sky-300" : v === "POSITIONAL_ONLY" ? "border-amber-500/50 text-amber-300" : v === "WATCHLIST_DOWNTREND" ? "border-zinc-500/60 text-zinc-300" : "border-rose-500/50 text-rose-300";
const pctText = (n: number | null) => (n == null ? "—" : `${n.toFixed(1)}%`);
const signedPct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;

// Plain-English proof: the multi-year, return, leverage and trend evidence behind the verdict.
function ProofBullets({ proof }: { proof: NonNullable<Pick["proof"]> }) {
  const lev = proof.liabToEquity == null ? "—" : `${proof.liabToEquity.toFixed(2)}× (liabilities / equity, not a true D/E)`;
  const trend = proof.ltpVs200 == null ? "—" : `${proof.ltpVs200 === "ABOVE" ? "above" : "below"} the 200 DMA${proof.goldenCross == null ? "" : proof.goldenCross ? ", 50 DMA ≥ 200 DMA" : ", no golden cross"}`;
  return (
    <ul className="mt-3 list-disc space-y-0.5 pl-5 text-xs text-zinc-300">
      <li>3Y profit CAGR: <span className="font-mono text-zinc-100">{pctText(proof.profitCagr3y)}</span> · {proof.multiYear}</li>
      <li>ROE {pctText(proof.roe)} · ROCE {pctText(proof.roce)}</li>
      <li>Leverage: {lev}</li>
      <li>200 DMA status: {trend}</li>
    </ul>
  );
}

const multipleText = (n: number | null | undefined) => (n == null ? "—" : n.toFixed(1));
const fetchedOn = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "—");

// Valuation with its basis and the fundamentals as-of date, so the user can see which filing period and price the numbers use.
function ValuationProvenance({ p }: { p: Pick }) {
  const v = p.valuation;
  const repriced = v.valuationBasis === "REPRICED_AT_CURRENT_PRICE" && v.repricedFrom;
  const pe = v.peRepriced ?? v.pe;
  return (
    <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
      <div className="text-[11px] text-zinc-500">Valuation and fundamentals</div>
      <p className="mt-1 text-zinc-200">
        P/E <span className="font-mono">{multipleText(pe)}</span> vs sector <span className="font-mono">{multipleText(v.sectorPe)}</span>
        {" · "}P/B <span className="font-mono">{multipleText(v.pb)}</span>
        {" · "}Earnings yield <span className="font-mono">{pctText(v.earningsYieldPct ?? null)}</span>
      </p>
      <p className="mt-1 text-zinc-400">
        {repriced
          ? `Repriced to ${inr(p.plan.price)} from the ${inr(v.repricedFrom!.close)} close on ${v.repricedFrom!.date}; served P/E ${multipleText(v.pe)}.`
          : v.valuationBasis === "TTM_EPS_BVPS_AT_LIVE_PRICE"
            ? "P/E = live price ÷ trailing four-quarter EPS; P/B = live price ÷ book value per share (quarterly record)."
            : "Multiples as served by the data source (no price basis available)."}
      </p>
      {p.proof?.pledgeWarning && (
        <p role="alert" className="mt-2 rounded border border-amber-700/60 bg-amber-950/40 px-2 py-1 text-amber-200">
          Risk warning: promoters have pledged {multipleText(p.proof.promoterPledgePct)}% of their holding, above 15%.
        </p>
      )}
      <p className="mt-1 text-[11px] text-zinc-500">
        Fundamentals as of <span className="font-semibold text-zinc-300">{p.fundamentals?.asOf ?? "—"}</span>
        {" · "}fetched {fetchedOn(p.fundamentals?.fetchedAt)}
        {" · "}source: {p.fundamentals?.source ?? "unavailable"}
        {" · "}price: {p.plan.priceSource === "LIVE_QUOTE" ? "live quote" : p.plan.priceSource === "LAST_CLOSE" ? "last daily close (no live quote)" : "price basis not recorded"}
      </p>
    </div>
  );
}

export function PickCard({ p, onSave, saving }: { p: Pick; onSave?: (p: Pick) => void; saving?: boolean }) {
  const ltp = p.technicals.ltp ?? p.plan.price;
  const zone = p.plan.accumulationZone;
  const position = zonePosition(ltp, zone);
  const stops = stopLevels(ltp, p.technicals.atr14, p.technicals.sma200);
  const invest = ltp != null && p.plan.qty > 0 ? p.plan.qty * ltp : null;
  const inr = (n: number | null) => (n == null ? "—" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
  const reasons = whyBullets(p);
  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">{p.symbol}</h3>
          <p className="mt-0.5 font-mono text-xs text-zinc-300">
            LTP {inr(ltp)}{position ? <span className="text-zinc-500"> · {position}</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded border px-2 py-1 text-xs ${verdictTone(p.verdict)}`}>{p.verdict.replace(/_/g, " ")}</span>
          {p.model ? <span className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200">{p.model.directionLabel}</span> : null}
          <span title="Ranking aid from fundamentals, valuation and technicals. Not a probability of gain." className="rounded border border-zinc-700 px-2 py-1 font-mono text-xs text-zinc-200">Conviction {p.score}/100</span>
        </div>
      </div>
      {p.model ? (
        <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-zinc-500">Model estimate from ATR and structural levels. Not a forecast or a guarantee.</span>
            <span className="text-zinc-300">Expected horizon: <span className="font-semibold text-zinc-100">{p.model.horizon.bucket}</span></span>
          </div>
          {p.model.horizon.basis === "UNAVAILABLE" && <p className="mt-1 text-[11px] text-zinc-500">Insufficient history — default horizon</p>}
          {p.model.targets ? (
            <dl className="mt-2 grid gap-2 sm:grid-cols-3">
              <div><dt className="text-zinc-500">Conservative target</dt><dd className="font-mono text-zinc-200">{inr(p.model.targets.conservative)}</dd></div>
              <div><dt className="text-zinc-500">Base expected target</dt><dd className="font-mono text-zinc-200">{inr(p.model.targets.base)} ({signedPct(p.model.targets.expectedMovePct)})</dd></div>
              <div><dt className="text-zinc-500">Downside invalidation</dt><dd className="font-mono text-zinc-200">{inr(p.model.targets.invalidation)}</dd></div>
            </dl>
          ) : null}
          <details className="mt-2">
            <summary className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-300">How this estimate is set</summary>
            <p className="mt-1 text-zinc-400">{p.model.basis}</p>
          </details>
        </div>
      ) : (
        <p className="mt-2 text-sm text-zinc-300">Holding horizon: <span className="font-semibold text-zinc-100">{horizonDisplay(p.horizon.label)}</span></p>
      )}

      {/* Entry & position plan */}
      <div className="mt-3 grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <div className="text-[11px] text-zinc-500">Entry plan</div>
          <p className="mt-1 font-semibold text-sky-300">{entryAction(ltp, zone)}</p>
          <p className="mt-1 text-zinc-400">Buy Zone {zone ? `${inr(zone.low)} – ${inr(zone.high)}` : "—"}</p>
        </div>
        <div>
          <div className="text-[11px] text-zinc-500">Position for {inr(p.plan.capital)}</div>
          <p className="mt-1 text-zinc-200">Qty: <span className="font-mono font-semibold">{p.plan.qty} shares</span></p>
          <p className="text-zinc-200">Est. investment: <span className="font-mono">{inr(invest)}</span></p>
          <p className="text-zinc-400">Est. Upstox delivery charges (round trip): <span className="font-mono">{inr(p.plan.deliveryChargesRoundTripEst)}</span></p>
        </div>
        <div>
          <div className="text-[11px] text-zinc-500">Stop-loss / review level</div>
          <p className="mt-1 text-zinc-200">{stops.volatilityLabel}: <span className="font-mono">{stops.format(stops.volatilityStop)}</span></p>
          <p className="text-zinc-200">{stops.structuralLabel}: <span className="font-mono">{stops.format(stops.structuralFloor)}</span></p>
          <p className="mt-1 text-[11px] text-zinc-500">Structural floor is the long-term exit line; the 2×ATR stop is the closer, volatility-based one.</p>
        </div>
        <div>
          <div className="text-[11px] text-zinc-500">Next review</div>
          <p className="mt-1 font-mono text-zinc-200">{p.plan.reviewDate} (90 days)</p>
          {p.corporateActions.upcoming.length > 0 ? (
            <>
              <p className="mt-1 text-zinc-300">Upcoming: {p.corporateActions.upcoming.map((a) => `${a.name} (${a.expiryDate})`).join(", ")}</p>
              <CautionBadge actions={p.corporateActions.upcoming} />
            </>
          ) : (
            <p className="mt-1 text-zinc-500">No upcoming corporate actions.</p>
          )}
        </div>
      </div>

      <ValuationProvenance p={p} />

      {p.proof && (
        <div className="mt-3">
          <div className="text-[11px] text-zinc-500">Fundamental and trend proof</div>
          <ProofBullets proof={p.proof} />
        </div>
      )}

      {/* Why this rating */}
      {reasons.length > 0 && (
        <div className="mt-3">
          <div className="text-[11px] text-zinc-500">Why this rating?</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-zinc-300">
            {reasons.map((r) => <li key={r}>{r}</li>)}
          </ul>
        </div>
      )}
      {p.dataQuality.partial && <p className="mt-2 text-xs text-amber-300">Partial data: {p.dataQuality.missing.join("; ")}</p>}

      <div className="mt-3 flex items-center justify-between gap-2">
        <p className="text-[11px] text-zinc-500">Research only. Not a trading instruction.</p>
        {onSave && (
          <button className="rounded border border-zinc-700 px-3 py-1.5 text-xs disabled:opacity-50" disabled={saving || !p.plan.price} onClick={() => onSave(p)}>
            {saving ? "Saving…" : "Save"}
          </button>
        )}
      </div>
    </article>
  );
}

function Calculator({ onSave, initialSymbol }: { onSave: (p: Pick) => Promise<void>; initialSymbol?: string }) {
  const [symbol, setSymbol] = useState(initialSymbol ?? "");
  const [capital, setCapital] = useState("25000");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Pick | null>(null);
  const [sourceNotes, setSourceNotes] = useState<string[]>([]);

  async function run() {
    setBusy(true); setError(null); setSourceNotes([]);
    try {
      const res = await fetch(`/api/long-term/evaluate?symbol=${encodeURIComponent(symbol)}&capital=${encodeURIComponent(capital)}`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setResult(body.result as Pick);
      const src = body.sources as { fundamentals: { ok: boolean; error?: string; partialErrors?: string[] }; dailyCandles: { ok: boolean; error?: string }; liveQuote: { ok: boolean; error?: string } } | undefined;
      const notes: string[] = [];
      if (src && !src.fundamentals.ok) notes.push(`Fundamentals unavailable: ${src.fundamentals.error}`);
      else if (src?.fundamentals.partialErrors?.length) notes.push(`Some fundamentals failed: ${src.fundamentals.partialErrors.join("; ")}`);
      if (src && !src.dailyCandles.ok) notes.push(`Daily candles unavailable: ${src.dailyCandles.error}`);
      if (src && !src.liveQuote.ok) notes.push(src.liveQuote.error ?? "No live quote.");
      setSourceNotes(notes);
    } catch (e) {
      setResult(null);
      setError(`Evaluation failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // Opened from Home with ?symbol=: evaluate once on arrival. A symbol typed by hand is only run on submit.
  const autoRan = useRef(false);
  useEffect(() => {
    if (initialSymbol && !autoRan.current) {
      autoRan.current = true;
      void run();
    }
    // run reads the current symbol and capital; it is meant to fire once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <h2 className="font-semibold text-zinc-100">Long-Term Stock Calculator</h2>
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <label className="flex flex-col gap-1 text-xs text-zinc-400">
          Stock Symbol
          <input className="rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100" placeholder="e.g. PRESTIGE" aria-label="Stock Symbol" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-zinc-400">
          Capital (₹)
          <input className="rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100" placeholder="25000" aria-label="Capital (₹)" inputMode="numeric" value={capital} onChange={(e) => setCapital(e.target.value)} />
        </label>
        <button className="rounded bg-zinc-100 px-3 py-2 text-sm font-medium text-zinc-900 disabled:opacity-50" disabled={busy || !symbol}>{busy ? "Evaluating…" : "Evaluate"}</button>
      </form>
      {error && <p className="mt-2 text-sm text-rose-300">{error}</p>}
      {sourceNotes.map((n) => <p key={n} className="mt-2 text-xs text-amber-300">{n}</p>)}
      {result && <div className="mt-4 max-w-xl"><PickCard p={result} onSave={onSave} /></div>}
    </section>
  );
}

function SavedHolding({ h, onChanged, onDeleted }: { h: Holding; onChanged: () => void; onDeleted: () => void }) {
  const [editing, setEditing] = useState(false);
  const [entry, setEntry] = useState(String(h.entryPrice));
  const [qty, setQty] = useState(String(h.quantity));
  const [entryDate, setEntryDate] = useState(h.entryDate);
  const [err, setErr] = useState<string | null>(null);
  const newEntry = Number(entry);
  const newQty = Number(qty);
  const previewReview = h.reviewBufferFraction != null && newEntry > 0 ? recalcLongTermReview(newEntry, h.reviewBufferFraction) : null;
  const previewGross = h.ltp != null && newEntry > 0 && newQty > 0 ? grossPnl(newEntry, h.ltp, newQty) : null;

  async function save() {
    setErr(null);
    const res = await fetch("/api/long-term/saved", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: h.id, entryPrice: newEntry, quantity: newQty, entryDate }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { setErr(body.error ?? `HTTP ${res.status}`); return; }
    setEditing(false);
    onChanged();
  }

  async function remove() {
    if (!window.confirm(`Delete the saved holding ${h.symbol}?`)) return;
    const res = await fetch(`/api/long-term/saved?id=${encodeURIComponent(h.id)}`, { method: "DELETE" });
    if (res.ok) onDeleted();
    else setErr(`Delete failed (HTTP ${res.status})`);
  }

  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-semibold text-zinc-100">{h.symbol}</h3>
        <span className="text-xs text-zinc-400">{h.horizonLabel}</span>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-xs text-zinc-400">
        <div><dt>Entry date</dt><dd className="text-zinc-200">{h.entryDate}</dd></div>
        <div><dt>LTP</dt><dd className="text-zinc-200">{inr(h.ltp)}</dd></div>
        <div><dt>Entry × qty</dt><dd className="text-zinc-200">{inr(h.entryPrice)} × {h.quantity}</dd></div>
        <div><dt>P&amp;L before charges</dt><dd className="text-zinc-200">{inr(h.grossPnl)}</dd></div>
        <div><dt>P&amp;L after est. delivery charges</dt><dd className="text-zinc-200">{inr(h.netPnl)}</dd></div>
        <div><dt>Buy zone</dt><dd className="text-zinc-200">{h.buyZone ? `${inr(h.buyZone.low)} – ${inr(h.buyZone.high)}` : "—"}</dd></div>
        <div><dt>Review / SL</dt><dd className="text-zinc-200">{inr(h.reviewLevel)} {h.reviewLevelBasis ? `(${h.reviewLevelBasis})` : ""}</dd></div>
      </dl>
      {editing && (
        <div className="mt-3 rounded-lg border border-sky-800/60 bg-zinc-950 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <input type="number" step="0.05" aria-label={`Entry price for ${h.symbol}`} className="w-28 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono" value={entry} onChange={(e) => setEntry(e.target.value)} />
            <input type="number" step="1" min="1" aria-label={`Quantity for ${h.symbol}`} className="w-20 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono" value={qty} onChange={(e) => setQty(e.target.value)} />
            <input type="date" aria-label={`Entry date for ${h.symbol}`} max={todayIst()} className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
            <button className="rounded bg-sky-600 px-2.5 py-1 font-semibold text-white" onClick={() => void save()}>Save changes</button>
            <button className="rounded border border-zinc-700 px-2 py-1" onClick={() => setEditing(false)}>Cancel</button>
          </div>
          <p className="mt-2 font-mono text-sky-300">
            Recalculated: review / SL {previewReview != null ? inr(previewReview) : "— (no saved buffer)"}
            {previewGross != null ? ` · P&L before charges ${inr(previewGross)}` : ""}
          </p>
        </div>
      )}
      {err && <p className="mt-2 text-xs text-rose-300">{err}</p>}
      <div className="mt-3 flex justify-end gap-2">
        {!editing && <button className="rounded border border-zinc-700 px-3 py-1.5 text-xs" onClick={() => { setEntry(String(h.entryPrice)); setQty(String(h.quantity)); setEntryDate(h.entryDate); setEditing(true); }}>Edit</button>}
        <button className="rounded border border-rose-800/70 px-3 py-1.5 text-xs text-rose-300" onClick={() => void remove()}>Delete</button>
      </div>
    </article>
  );
}

export function LongTermTab({ initialSymbol }: { initialSymbol?: string }) {
  const [snap, setSnap] = useState<Snapshot>(null);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [holdings, setHoldings] = useState<Holding[] | null>(null);
  const [holdingsError, setHoldingsError] = useState<string | null>(null);

  async function load() {
    try {
      const res = await fetch("/api/long-term/recommendations", { cache: "no-store" });
      if (!res.ok) { setMessage("Long-term store unavailable right now."); return; }
      const body = await res.json();
      setSnap(body.snapshot);
      setRunning(Boolean(body.running));
    } catch {
      setMessage("Could not reach the long-term recommendations. Check the connection and refresh.");
    }
  }

  async function loadHoldings() {
    try {
      const res = await fetch("/api/long-term/saved", { cache: "no-store" });
      if (!res.ok) { setHoldingsError("Saved long-term stocks are unavailable right now."); setHoldings(null); return; }
      const body = await res.json();
      setHoldingsError(null);
      setHoldings(body.holdings as Holding[]);
    } catch {
      setHoldingsError("Could not reach saved long-term stocks.");
      setHoldings(null);
    }
  }

  // Initial fetch on mount only; the state updates land after each await.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); void loadHoldings(); }, []);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void load(); }, 15_000);
    return () => clearInterval(t);
  }, [running]);

  async function saveHolding(p: Pick) {
    if (!p.plan.price || p.plan.reviewLevel == null) return;
    setSaving(p.symbol);
    try {
      const res = await fetch("/api/long-term/saved", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          symbol: p.symbol,
          entryPrice: p.plan.price,
          quantity: p.plan.qty,
          horizonCode: p.horizon.code,
          horizonLabel: p.horizon.label,
          verdict: p.verdict,
          score: p.score,
          buyZone: p.plan.accumulationZone,
          reviewLevel: p.plan.reviewLevel,
          reviewLevelBasis: p.plan.reviewLevelBasis,
          reviewBufferFraction: longTermBufferPct(p.plan.price, p.plan.reviewLevel),
          reviewDate: p.plan.reviewDate,
        }),
      });
      const body = await res.json().catch(() => ({}));
      setMessage(res.ok ? `${p.symbol} saved to long-term holdings.` : `Not saved: ${body.error ?? res.status}`);
      if (res.ok) void loadHoldings();
    } catch {
      setMessage(`Not saved: could not reach the server for ${p.symbol}.`);
    } finally {
      setSaving(null);
    }
  }

  async function refresh() {
    setMessage(null);
    try {
      const res = await fetch("/api/long-term/scan", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (res.status === 202) { setRunning(true); setMessage("Scan started. This takes a few minutes."); }
      else if (res.status === 409) { setRunning(true); setMessage("A scan is already running."); }
      else setMessage(body.error ?? `Scan not started (${body.status ?? res.status}).`);
    } catch {
      setMessage("Scan not started: could not reach the server.");
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 text-zinc-200">
      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-zinc-100">Top Long-Term Recommendations</h2>
            {snap && <p className="text-xs text-zinc-500">Week of {snap.weekKey} · screened {snap.screened} · passed Stage 1 {snap.stage1Passed} · evaluated {snap.evaluated}</p>}
          </div>
          <button className="rounded border border-zinc-700 px-3 py-2 text-sm disabled:opacity-50" disabled={running} onClick={() => void refresh()}>{running ? "Scanning…" : "Refresh scan"}</button>
        </div>
        {message && <p className="mb-3 text-sm text-zinc-400">{message}</p>}
        {snap && snap.picks.length === 0 && <p className="text-sm text-zinc-400">No stock qualified this week. The scanner does not pad the list.</p>}
        <div className="grid gap-3 md:grid-cols-2">{snap?.picks.map((p) => <PickCard key={p.symbol} p={p} onSave={saveHolding} saving={saving === p.symbol} />)}</div>
      </section>

      <Calculator onSave={saveHolding} initialSymbol={initialSymbol} />

      <section>
        <h2 className="mb-3 text-lg font-semibold text-zinc-100">Saved Long-Term Stocks</h2>
        {holdingsError && <p className="text-sm text-rose-300">{holdingsError}</p>}
        {holdings && holdings.length === 0 && <p className="text-sm text-zinc-400">No saved long-term stocks yet. Use Save on a recommendation or a calculator result.</p>}
        <div className="grid gap-3 md:grid-cols-2">
          {holdings?.map((h) => (
            <SavedHolding key={h.id} h={h} onChanged={() => void loadHoldings()} onDeleted={() => void loadHoldings()} />
          ))}
        </div>
      </section>
    </div>
  );
}
