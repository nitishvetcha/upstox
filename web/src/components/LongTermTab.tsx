"use client";

import { useEffect, useState } from "react";
import { grossPnl, longTermBufferPct, recalcLongTermReview } from "@/lib/levelRecalc";

type Horizon = { code: string; label: string; reasons: string[] };
type Pick = {
  symbol: string; score: number; verdict: string; horizon: Horizon;
  valuation: { pe: number | null; sectorPe: number | null; pb: number | null; sectorPb: number | null; verdict: string };
  plan: { qty: number; price: number | null; deliveryChargesRoundTripEst: number | null; accumulationZone: { low: number; high: number } | null; reviewLevel: number | null; reviewLevelBasis: string | null; reviewDate: string };
  corporateActions: { upcoming: { name: string; expiryDate: string }[] };
  dataQuality: { partial: boolean; missing: string[] };
};
type Snapshot = { weekKey: string; generatedAt: string; status: string; screened: number; stage1Passed: number; evaluated: number; picks: Pick[] } | null;
type Holding = {
  id: string; symbol: string; savedAt: string; entryDate: string; entryPrice: number; quantity: number;
  horizonLabel: string; buyZone: { low: number; high: number } | null;
  reviewLevel: number | null; reviewLevelBasis: string | null; reviewBufferFraction: number | null; reviewDate: string;
  ltp: number | null; grossPnl: number | null; deliveryChargesEst: number | null; netPnl: number | null;
};

const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const pct = (n: number | null) => (n == null ? "—" : n.toFixed(2));
const inr = (n: number | null) => (n == null ? "—" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
const verdictTone = (v: string) =>
  v === "CORE_ACCUMULATE" ? "border-emerald-500/50 text-emerald-300" : v === "ACCUMULATE_ON_DIPS" ? "border-sky-500/50 text-sky-300" : v === "POSITIONAL_ONLY" ? "border-amber-500/50 text-amber-300" : "border-rose-500/50 text-rose-300";

function PickCard({ p, onSave, saving }: { p: Pick; onSave?: (p: Pick) => void; saving?: boolean }) {
  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-semibold text-zinc-100">{p.symbol}</h3>
        <span className={`rounded border px-2 py-1 text-xs ${verdictTone(p.verdict)}`}>{p.verdict.replace(/_/g, " ")} · {p.score}/100</span>
      </div>
      <p className="mt-2 text-sm text-zinc-300">{p.horizon.label}</p>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-xs text-zinc-400">
        <div><dt>P/E vs sector</dt><dd className="text-zinc-200">{pct(p.valuation.pe)} vs {pct(p.valuation.sectorPe)}</dd></div>
        <div><dt>Buy zone (200/50 DMA)</dt><dd className="text-zinc-200">{p.plan.accumulationZone ? `${inr(p.plan.accumulationZone.low)} – ${inr(p.plan.accumulationZone.high)}` : "—"}</dd></div>
        <div><dt>Review / SL</dt><dd className="text-zinc-200">{inr(p.plan.reviewLevel)} {p.plan.reviewLevelBasis ? `(${p.plan.reviewLevelBasis})` : ""}</dd></div>
        <div><dt>Next review</dt><dd className="text-zinc-200">{p.plan.reviewDate}</dd></div>
      </dl>
      {p.corporateActions.upcoming.length > 0 && (
        <p className="mt-2 text-xs text-zinc-400">Upcoming: {p.corporateActions.upcoming.map((a) => `${a.name} (${a.expiryDate})`).join(", ")}</p>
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

function Calculator({ onSave }: { onSave: (p: Pick) => Promise<void> }) {
  const [symbol, setSymbol] = useState("");
  const [capital, setCapital] = useState("25000");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Pick | null>(null);

  async function run() {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/long-term/evaluate?symbol=${encodeURIComponent(symbol)}&capital=${encodeURIComponent(capital)}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setResult(body.result as Pick);
    } catch (e) {
      setResult(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <h2 className="font-semibold text-zinc-100">Long-Term Stock Calculator</h2>
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <input className="rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm" placeholder="NSE symbol, e.g. TCS" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
        <input className="rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm" inputMode="numeric" value={capital} onChange={(e) => setCapital(e.target.value)} />
        <button className="rounded bg-zinc-100 px-3 py-2 text-sm font-medium text-zinc-900 disabled:opacity-50" disabled={busy || !symbol}>{busy ? "Evaluating…" : "Evaluate"}</button>
      </form>
      {error && <p className="mt-2 text-sm text-rose-300">{error}</p>}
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

export function LongTermTab() {
  const [snap, setSnap] = useState<Snapshot>(null);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [holdings, setHoldings] = useState<Holding[] | null>(null);
  const [holdingsError, setHoldingsError] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/long-term/recommendations", { cache: "no-store" });
    if (!res.ok) { setMessage("Long-term store unavailable right now."); return; }
    const body = await res.json();
    setSnap(body.snapshot);
    setRunning(Boolean(body.running));
  }

  async function loadHoldings() {
    const res = await fetch("/api/long-term/saved", { cache: "no-store" });
    if (!res.ok) { setHoldingsError("Saved long-term stocks are unavailable right now."); setHoldings(null); return; }
    const body = await res.json();
    setHoldingsError(null);
    setHoldings(body.holdings as Holding[]);
  }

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
    } finally {
      setSaving(null);
    }
  }

  async function refresh() {
    setMessage(null);
    const res = await fetch("/api/long-term/scan", { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (res.status === 202) { setRunning(true); setMessage("Scan started. This takes a few minutes."); }
    else if (res.status === 409) { setRunning(true); setMessage("A scan is already running."); }
    else setMessage(body.error ?? `Scan not started (${body.status ?? res.status}).`);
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

      <Calculator onSave={saveHolding} />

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
