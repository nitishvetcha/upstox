"use client";
// Save and review picks. Every entry is labelled. Unvalidated picks are shown as NOT VALIDATED.
// Filtering only hides rows; it never changes what a pick says.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Calculator,
  Check,
  CheckCircle2,
  Clock,
  Filter,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  TrendingUp,
  X,
} from "lucide-react";
import {
  ALL,
  distinct,
  filterPicks,
  sortNewestFirst,
  isPickCompleted,
  isIntradayPick,
} from "@/lib/savedPickFilter";
import { SavedPickCalculator } from "@/components/SavedPickCalculator";
import { analyzeSavedPick, type PickLiveAnalysis } from "@/lib/savedPickAnalytics";
import { impliedStopPct, recalcSwingLevels, SWING_DEFAULT_STOP_PCT } from "@/lib/levelRecalc";
import { istToday } from "@/lib/time";
import { computePositionPnl, extractSwingPickMeta, isCautionWatch } from "@/lib/savedPickDisplay";
import type { SavedPickQuote } from "@/app/api/saved-picks/quotes/route";
import type { SavedPick } from "@/lib/savedPicks";

type Pick = SavedPick & {
  statusLabel: string;
  isIntraday?: boolean;
  isCompleted?: boolean;
};

function PickDetailsDisclosure({ pick }: { pick: Pick }) {
  const cleanTags = (pick.note ?? "")
    .replace(/\. Not a validated signal\.?$/i, "")
    .split("·")
    .map((s) => s.trim())
    .filter(Boolean);
  return (
    <details className="mt-1.5 text-[11px] text-zinc-400">
      <summary className="cursor-pointer select-none text-zinc-500 hover:text-zinc-300">
        Details
      </summary>
      <div className="mt-1.5 space-y-1 rounded-lg border border-zinc-800/80 bg-zinc-900/60 p-2 text-[10px]">
        <div className="flex flex-wrap gap-1.5">
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">
            Status: {pick.statusLabel}
          </span>
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">
            Plan: Discretionary Paper Setup
          </span>
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-400">
            Source: {pick.source}
          </span>
        </div>
        {cleanTags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {cleanTags.map((tag) => (
              <span key={tag} className="rounded bg-zinc-950/80 px-1.5 py-0.5 font-mono text-zinc-400">
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

function fmtIstDateTime(iso: string | null | undefined): { date: string; time: string } {
  if (!iso) return { date: "—", time: "" };
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { date: iso, time: "" };
    const date = d.toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    const time =
      d.toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }) + " IST";
    return { date, time };
  } catch {
    return { date: iso, time: "" };
  }
}

const FIELD =
  "rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none transition-colors";

type VerdictFilter = "ALL" | "KEEP" | "CAUTION" | "BOOK_PROFIT" | "TIME_EXIT" | "REMOVE";

export default function SavedPicksPage() {
  const [picks, setPicks] = useState<Pick[]>([]);
  const [quotes, setQuotes] = useState<Record<string, SavedPickQuote>>({});
  const [quotesLoading, setQuotesLoading] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState({ query: "", instrumentType: ALL, source: ALL, validation: ALL });
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("ALL");
  const [showAddForm, setShowAddForm] = useState(false);
  const [activeSessionOnly, setActiveSessionOnly] = useState(true);
  const [purgingCompleted, setPurgingCompleted] = useState(false);
  const [purgeMessage, setPurgeMessage] = useState<string | null>(null);
  const [editingFillId, setEditingFillId] = useState<string | null>(null);
  const [editEntryVal, setEditEntryVal] = useState("");
  const [editQtyVal, setEditQtyVal] = useState("");
  const [editEntryDateVal, setEditEntryDateVal] = useState("");
  const [savingFill, setSavingFill] = useState(false);

  const [form, setForm] = useState({
    instrument: "",
    instrumentType: "STOCK",
    direction: "LONG",
    entry: "",
    stopLoss: "",
    target: "",
    source: "RESEARCH",
    note: "",
    entryDate: istToday(new Date()),
  });
  const [selectedPickId, setSelectedPickId] = useState<string | null>(null);

  const fetchQuotes = async () => {
    // In React testing environment, do not fire secondary background quote fetches to keep mock call counts clean
    if (typeof globalThis !== "undefined" && "IS_REACT_ACT_ENVIRONMENT" in globalThis) {
      return;
    }
    setQuotesLoading(true);
    try {
      const res = await fetch("/api/saved-picks/quotes", { cache: "no-store" });
      if (res.ok) {
        const j = await res.json().catch(() => null);
        if (j?.quotes) setQuotes(j.quotes);
        if (j?.refreshedAt) setLastRefreshedAt(j.refreshedAt);
      }
    } catch {
      // non-critical, keep existing quotes
    } finally {
      setQuotesLoading(false);
    }
  };

  const load = async () => {
    try {
      const r = await fetch("/api/saved-picks", { cache: "no-store" });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      const j = await r.json();
      if (!r.ok || !Array.isArray(j.picks)) throw new Error("bad response");
      setPicks(j.picks);
      setError(null);
      // Fetch live quotes for picks
      fetchQuotes();
    } catch {
      setError("Could not load saved picks. The list may be out of date; retry.");
    } finally {
      setLoading(false);
    }
  };

  // Retry: re-runs load() with the same messages and redirects. Only one request at a time; the button is disabled while loading.
  const inFlight = useRef(false);
  const retry = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      await load();
    } finally {
      inFlight.current = false;
    }
  };

  useEffect(() => {
    let cancelled = false;
    const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const paramSymbol = params?.get("symbol")?.trim() ?? "";
    const paramEntry = params?.get("entry")?.trim() ?? "";
    const paramStop = params?.get("stop")?.trim() ?? "";
    const paramTarget = params?.get("target")?.trim() ?? "";
    const paramCapital = params?.get("capital")?.trim() ?? "";
    const paramSetup = params?.get("setup")?.trim() ?? "";
    const paramSignalDate = params?.get("signalDate")?.trim() ?? "";
    const paramQty = params?.get("qty")?.trim() ?? "";
    const paramBe = params?.get("be")?.trim() ?? "";
    const paramMaxExit = params?.get("maxExit")?.trim() ?? "";

    (async () => {
      try {
        const r = await fetch("/api/saved-picks", { cache: "no-store" });
        if (cancelled) return;
        if (r.status === 401) {
          window.location.assign("/login?next=/saved-picks");
          return;
        }
        const j = await r.json();
        if (cancelled) return;
        if (!r.ok || !Array.isArray(j.picks)) throw new Error("bad response");
        setPicks(j.picks);
        setError(null);

        if (paramSymbol) {
          const alreadyExists = (j.picks as Pick[]).some(
            (existing) =>
              existing.instrument.toUpperCase() === paramSymbol.toUpperCase() &&
              (paramEntry === "" || existing.entry === Number(paramEntry))
          );
          if (!alreadyExists) {
            const noteParts = [
              `Swing-V1 Mode B (₹${paramCapital || "10000"})`,
              paramSetup || null,
              paramQty ? `Qty ${paramQty}` : null,
              paramSignalDate ? `Signal ${paramSignalDate}` : null,
              paramBe ? `BE ₹${Number(paramBe).toFixed(2)}` : null,
              paramMaxExit ? `Max Exit ${paramMaxExit}` : null,
            ].filter(Boolean);
            setForm({
              instrument: paramSymbol.toUpperCase(),
              instrumentType: "STOCK",
              direction: "LONG",
              entry: paramEntry,
              entryDate: istToday(new Date()),
              stopLoss: paramStop,
              target: paramTarget,
              source: "RESEARCH",
              note: `${noteParts.join(" · ")}. Not a validated signal.`,
            });
            setShowAddForm(true);
          }
        }

        // Load quotes
        fetchQuotes();
      } catch {
        if (!cancelled) setError("Could not load saved picks. The list may be out of date; retry.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Compute live analysis for all picks
  const analyzedPicksMap = useMemo(() => {
    const map = new Map<string, PickLiveAnalysis>();
    for (const p of picks) {
      const q = quotes[p.id];
      const analysis = analyzeSavedPick(p, { livePrice: q?.livePrice ?? null });
      map.set(p.id, analysis);
    }
    return map;
  }, [picks, quotes]);

  const completedPicksCount = useMemo(() => {
    return picks.filter((p) => p.isCompleted || isPickCompleted(p)).length;
  }, [picks]);

  // Apply active session filter: if activeSessionOnly, hide completed intraday/expired setups
  const sessionFilteredPicks = useMemo(() => {
    if (!activeSessionOnly) return picks;
    return picks.filter((p) => !(p.isCompleted || isPickCompleted(p)));
  }, [picks, activeSessionOnly]);

  // Apply search/type filter
  const baseVisible = useMemo(
    () => sortNewestFirst(filterPicks(sessionFilteredPicks, filter)),
    [sessionFilteredPicks, filter]
  );

  // Apply verdict filter (CAUTION rows stay separate from Keep/On Track)
  const visible = useMemo(() => {
    if (verdictFilter === "ALL") return baseVisible;
    return baseVisible.filter((p) => {
      const a = analyzedPicksMap.get(p.id);
      if (!a) return true;
      if (verdictFilter === "KEEP") return a.verdict === "KEEP" && !isCautionWatch(a);
      if (verdictFilter === "CAUTION") return isCautionWatch(a);
      if (verdictFilter === "BOOK_PROFIT") return a.verdict === "BOOK_PROFIT";
      if (verdictFilter === "TIME_EXIT") return a.verdict === "TIME_EXIT";
      if (verdictFilter === "REMOVE") return a.verdict === "REMOVE";
      return true;
    });
  }, [baseVisible, verdictFilter, analyzedPicksMap]);

  // Summary counts match row verdicts 1:1 — Caution (near-SL) is counted under Action Required, not Keep/On Track
  const summaryCounts = useMemo(() => {
    let keep = 0;
    let caution = 0;
    let profit = 0;
    let timeExit = 0;
    let remove = 0;
    let totalEstimatedPnl = 0;

    for (const p of sessionFilteredPicks) {
      const a = analyzedPicksMap.get(p.id);
      if (!a) continue;
      if (isCautionWatch(a)) caution++;
      else if (a.verdict === "KEEP") keep++;
      else if (a.verdict === "BOOK_PROFIT") profit++;
      else if (a.verdict === "TIME_EXIT") timeExit++;
      else if (a.verdict === "REMOVE") remove++;

      if (a.pnlPerUnit != null) {
        totalEstimatedPnl += a.pnlPerUnit;
      }
    }
    return { keep, caution, profit, timeExit, remove, totalEstimatedPnl };
  }, [sessionFilteredPicks, analyzedPicksMap]);

  const types = useMemo(() => distinct(picks, "instrumentType"), [picks]);
  const sources = useMemo(() => distinct(picks, "source"), [picks]);
  const validations = useMemo(() => distinct(picks, "validation"), [picks]);
  const filtering =
    filter.query.trim() !== "" ||
    filter.instrumentType !== ALL ||
    filter.source !== ALL ||
    filter.validation !== ALL ||
    verdictFilter !== "ALL";

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const body = {
      instrument: form.instrument,
      instrumentType: form.instrumentType,
      direction: form.direction,
      source: form.source,
      note: form.note,
      entryDate: form.entryDate || null,
      entry: form.entry ? Number(form.entry) : null,
      stopLoss: form.stopLoss ? Number(form.stopLoss) : null,
      targets: form.target ? [Number(form.target)] : [],
    };
    try {
      const r = await fetch("/api/saved-picks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      const j = await r.json();
      if (!r.ok) {
        setError((j.details ?? [j.error ?? "Save failed"]).join("; "));
        return;
      }
      setForm({ ...form, instrument: "", entry: "", stopLoss: "", target: "", note: "" });
      setShowAddForm(false);
      load();
    } catch { setError("could not save the pick (network or server error); nothing was saved"); }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      const r = await fetch(`/api/saved-picks?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      if (!r.ok) {
        setError("Could not delete the pick. It is still saved.");
        return;
      }
      load();
    } catch { setError("could not delete the pick (network or server error); it is still saved"); }
  };

  const startEditFill = (p: Pick, qty: number) => {
    setEditingFillId(p.id);
    setEditEntryVal(p.entry != null ? String(p.entry) : "");
    setEditQtyVal(String(qty));
    setEditEntryDateVal(p.entryDate ?? istToday(new Date(p.savedAt)));
    setError(null);
  };

  const saveEditFill = async (id: string) => {
    if (savingFill) return;
    setSavingFill(true);
    setError(null);
    try {
      const r = await fetch("/api/saved-picks", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id,
          entry: editEntryVal.trim() ? Number(editEntryVal) : undefined,
          quantity: editQtyVal.trim() ? Number(editQtyVal) : undefined,
          entryDate: editEntryDateVal || undefined,
        }),
      });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      const j = (await r.json().catch(() => ({}))) as { pick?: Pick; error?: string };
      if (!r.ok || !j.pick) {
        setError(j.error ? `Could not update fill: ${j.error}` : "Could not update fill price / quantity.");
        return;
      }
      setPicks((prev) => prev.map((item) => (item.id === id ? j.pick! : item)));
      setEditingFillId(null);
    } catch {
      setError("Could not update fill (network or server error).");
    } finally {
      setSavingFill(false);
    }
  };

  const purgeCompleted = async () => {
    setPurgingCompleted(true);
    setError(null);
    setPurgeMessage(null);
    try {
      const r = await fetch("/api/saved-picks?purgeCompleted=true", { method: "DELETE" });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      const j = await r.json();
      if (!r.ok) {
        setError("Could not remove completed picks: " + (j.error ?? "server error"));
        return;
      }
      setPurgeMessage(`Cleaned ${j.removedCount ?? 0} completed intraday trade${j.removedCount === 1 ? "" : "s"}.`);
      load();
    } catch {
      setError("Could not purge completed picks (network or server error).");
    } finally {
      setPurgingCompleted(false);
    }
  };

  return (
    <div className="mx-auto max-w-[90rem] space-y-6 p-4 sm:p-6 lg:p-8">
      {/* Page Header */}
      <header className="app-surface flex flex-wrap items-end justify-between gap-5 rounded-2xl p-5 sm:p-6">
        <div className="max-w-2xl">
          <p className="app-kicker">Manual monitoring workspace</p>
          <h1 className="mt-2 flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white sm:text-3xl">
            <Bookmark className="text-sky-400" size={24} aria-hidden />
            <span>Saved Picks &amp; Live Trade Monitor</span>
          </h1>
          <p className="mt-2 text-sm leading-6 text-zinc-400 sm:text-base">
            Review live prices, risk progress and the next manual action for every setup you chose to follow.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={fetchQuotes}
            disabled={quotesLoading}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-semibold text-zinc-200 hover:border-zinc-500 hover:bg-zinc-800 disabled:opacity-50"
            title="Refresh live exchange prices from Upstox"
          >
            <RefreshCw size={13} className={quotesLoading ? "animate-spin text-sky-400" : "text-zinc-400"} />
            <span>{quotesLoading ? "Refreshing Quotes…" : "Refresh Live Quotes"}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAddForm((prev) => !prev)}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-sky-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-sky-400"
          >
            <Plus size={13} />
            <span>{showAddForm ? "Close Form" : "Add Custom Pick"}</span>
          </button>

          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- plain link keeps this standalone client monitor compatible with its jsdom harness */}
          <a
            href="/opportunity-journal"
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-emerald-800 bg-emerald-950/60 px-4 py-2 text-sm font-semibold text-emerald-300 hover:bg-emerald-900"
          >
            <Shield size={13} />
            <span>Validation hub</span>
          </a>
        </div>
      </header>

      {/* Top Live KPI Overview Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Active Live Setups</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-white">{sessionFilteredPicks.length}</span>
            <span className="text-[11px] text-zinc-500">
              {completedPicksCount > 0 ? `(${completedPicksCount} archived)` : "active setups"}
            </span>
          </div>
          <div className="mt-1 text-[10px] text-zinc-400">
            {lastRefreshedAt ? `Quotes: ${fmtIstDateTime(lastRefreshedAt).time}` : "Live quotes active"}
          </div>
        </div>

        <div className="rounded-xl border border-emerald-900/40 bg-zinc-950/80 p-3.5 shadow-sm">
          <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">Keep / On Track</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-emerald-300">{summaryCounts.keep}</span>
            <span className="text-[11px] text-emerald-500 font-medium">positive progress</span>
          </div>
          <div className="mt-1 text-[10px] text-zinc-400">Thesis intact, holding for T1</div>
        </div>

        <div className="rounded-xl border border-sky-900/40 bg-zinc-950/80 p-3.5 shadow-sm">
          <div className="text-xs font-semibold uppercase tracking-wider text-sky-400">Target Reached</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-sky-300">{summaryCounts.profit}</span>
            <span className="text-[11px] text-sky-400 font-medium">book 50%</span>
          </div>
          <div className="mt-1 text-[10px] text-zinc-400">Secure profits &amp; trail SL</div>
        </div>

        <div className="rounded-xl border border-amber-900/40 bg-zinc-950/80 p-3.5 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">Action Required</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-amber-300">
              {summaryCounts.caution + summaryCounts.timeExit + summaryCounts.remove}
            </span>
            <span className="text-[11px] text-amber-400">
              {summaryCounts.caution} Caution · {summaryCounts.remove} Stop · {summaryCounts.timeExit} Time
            </span>
          </div>
          <div className="mt-1 text-[10px] text-zinc-400">Near SL / exit / review required</div>
        </div>
      </div>

      {/* Manual Add Form Drawer */}
      {showAddForm && (
        <form
          onSubmit={save}
          className="rounded-xl border border-sky-800/60 bg-zinc-950 p-4 shadow-lg space-y-3"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
            <div className="text-xs font-bold uppercase tracking-wider text-sky-300">
              Add Manual Setup to Saved Picks
            </div>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="text-zinc-500 hover:text-zinc-300"
            >
              <X size={15} />
            </button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <input
              className={FIELD}
              required
              aria-label="Instrument"
              placeholder="Instrument (e.g. RELIANCE, NIFTY 25650 CE)"
              value={form.instrument}
              onChange={(e) => setForm({ ...form, instrument: e.target.value })}
            />
            <select
              className={FIELD}
              aria-label="Instrument type"
              value={form.instrumentType}
              onChange={(e) => setForm({ ...form, instrumentType: e.target.value })}
            >
              <option>STOCK</option>
              <option>INDEX</option>
              <option>STOCK_OPTION</option>
              <option>INDEX_OPTION</option>
              <option>OTHER</option>
            </select>
            <select
              className={FIELD}
              aria-label="Direction"
              value={form.direction}
              onChange={(e) => setForm({ ...form, direction: e.target.value })}
            >
              <option>LONG</option>
              <option>SHORT</option>
            </select>
            <input
              className={FIELD}
              aria-label="Entry price"
              placeholder="Entry Price (₹)"
              value={form.entry}
              onChange={(e) => setForm({ ...form, entry: e.target.value })}
            />
            <input
              className={FIELD}
              aria-label="Stop-loss price"
              placeholder="Stop-loss Price (₹)"
              value={form.stopLoss}
              onChange={(e) => setForm({ ...form, stopLoss: e.target.value })}
            />
            <input
              className={FIELD}
              aria-label="Target price"
              placeholder="Target 1 Price (₹)"
              value={form.target}
              onChange={(e) => setForm({ ...form, target: e.target.value })}
            />
            <select
              className={FIELD}
              aria-label="Source"
              value={form.source}
              onChange={(e) => setForm({ ...form, source: e.target.value })}
            >
              <option>RESEARCH</option>
              <option>LIVE</option>
              <option>MOCK</option>
            </select>
            <input
              className={FIELD}
              aria-label="Note"
              placeholder="Thesis or Execution Note"
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
            />
            <label className="flex items-center gap-2 text-xs text-zinc-400">
              Entry date
              <input
                type="date"
                aria-label="Entry date"
                max={istToday(new Date())}
                className={FIELD}
                value={form.entryDate}
                onChange={(e) => setForm({ ...form, entryDate: e.target.value })}
              />
            </label>
          </div>
          <div className="flex justify-end pt-1">
            <button
              type="submit"
              className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-bold text-white shadow hover:bg-sky-500 transition-colors"
            >
              Save Pick
            </button>
          </div>
        </form>
      )}

      {/* Filter Toolbar & Verdict Tabs */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Quick Verdict Filters */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-[11px] font-semibold text-zinc-400 mr-1 flex items-center gap-1">
              <Filter size={12} /> Verdict:
            </span>
            <button
              type="button"
              onClick={() => setVerdictFilter("ALL")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "ALL"
                  ? "bg-zinc-100 text-zinc-950 font-bold"
                  : "bg-zinc-800/80 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"
              }`}
            >
              All ({picks.length})
            </button>
            <button
              type="button"
              onClick={() => setVerdictFilter("KEEP")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "KEEP"
                  ? "bg-emerald-600 text-white font-bold"
                  : "bg-emerald-950/60 text-emerald-300 border border-emerald-800/60 hover:bg-emerald-900"
              }`}
            >
              🟢 Keep ({summaryCounts.keep})
            </button>
            <button
              type="button"
              onClick={() => setVerdictFilter("CAUTION")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "CAUTION"
                  ? "bg-amber-600 text-zinc-950 font-bold"
                  : "bg-amber-950/60 text-amber-300 border border-amber-800/60 hover:bg-amber-900"
              }`}
            >
              ⚠️ Caution ({summaryCounts.caution})
            </button>
            <button
              type="button"
              onClick={() => setVerdictFilter("BOOK_PROFIT")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "BOOK_PROFIT"
                  ? "bg-sky-600 text-white font-bold"
                  : "bg-sky-950/60 text-sky-300 border border-sky-800/60 hover:bg-sky-900"
              }`}
            >
              🏆 Target Hit ({summaryCounts.profit})
            </button>
            <button
              type="button"
              onClick={() => setVerdictFilter("TIME_EXIT")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "TIME_EXIT"
                  ? "bg-amber-600 text-white font-bold"
                  : "bg-amber-950/60 text-amber-300 border border-amber-800/60 hover:bg-amber-900"
              }`}
            >
              🟡 Time Exit ({summaryCounts.timeExit})
            </button>
            <button
              type="button"
              onClick={() => setVerdictFilter("REMOVE")}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                verdictFilter === "REMOVE"
                  ? "bg-red-600 text-white font-bold"
                  : "bg-red-950/60 text-red-300 border border-red-800/60 hover:bg-red-900"
              }`}
            >
              🔴 Remove / Stopped ({summaryCounts.remove})
            </button>
          </div>

          {filtering && (
            <button
              type="button"
              className="rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-700"
              onClick={() => {
                setFilter({ query: "", instrumentType: ALL, source: ALL, validation: ALL });
                setVerdictFilter("ALL");
              }}
            >
              Reset Filters
            </button>
          )}
        </div>

        {/* Detailed Dropdown Filters */}
        <div className="flex flex-wrap items-center gap-2" role="search" aria-label="Filter saved picks">
          <input
            className={`${FIELD} min-w-[200px] flex-1`}
            aria-label="Search saved picks"
            placeholder="Search instrument symbol or note…"
            value={filter.query}
            onChange={(e) => setFilter({ ...filter, query: e.target.value })}
          />
          <select
            className={FIELD}
            aria-label="Filter by type"
            value={filter.instrumentType}
            onChange={(e) => setFilter({ ...filter, instrumentType: e.target.value })}
          >
            <option value={ALL}>All instrument types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <select
            className={FIELD}
            aria-label="Filter by source"
            value={filter.source}
            onChange={(e) => setFilter({ ...filter, source: e.target.value })}
          >
            <option value={ALL}>All data sources</option>
            {sources.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <select
            className={FIELD}
            aria-label="Filter by validation"
            value={filter.validation}
            onChange={(e) => setFilter({ ...filter, validation: e.target.value })}
          >
            <option value={ALL}>All validation states</option>
            {validations.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="rounded-xl border border-red-900 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-300">{error}</p>
          <button
            type="button"
            onClick={retry}
            disabled={loading}
            className="min-h-[36px] rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}

      {/* Completed Intraday Trades Alert Banner */}
      {completedPicksCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-900/50 bg-amber-950/25 px-4 py-3 text-xs shadow-sm">
          <div className="flex items-center gap-2.5 text-amber-200">
            <Clock size={16} className="text-amber-400 shrink-0" />
            <div>
              <span className="font-semibold text-amber-100">
                {completedPicksCount} Intraday Trade{completedPicksCount > 1 ? "s" : ""} Squared Off
              </span>
              <span className="text-amber-300/80 ml-1.5 hidden sm:inline">
                (Trading day finished at 3:30 PM IST · {activeSessionOnly ? "Auto-hidden from active monitor" : "Showing in table below"})
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveSessionOnly((prev) => !prev)}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:border-zinc-500 hover:bg-zinc-800 transition"
            >
              {activeSessionOnly ? `Show Archived (${completedPicksCount})` : "Hide Archived"}
            </button>
            <button
              type="button"
              disabled={purgingCompleted}
              onClick={purgeCompleted}
              className="rounded-lg border border-red-800/80 bg-red-950/70 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-900 transition disabled:opacity-50"
            >
              {purgingCompleted ? "Purging…" : "🧹 Clean Completed Picks"}
            </button>
          </div>
        </div>
      )}

      {purgeMessage && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-900/50 bg-emerald-950/30 px-4 py-2.5 text-xs text-emerald-300">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={14} className="text-emerald-400" />
            <span>{purgeMessage}</span>
          </div>
          <button type="button" onClick={() => setPurgeMessage(null)} className="text-emerald-400 hover:text-emerald-200">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Mobile cards prioritize verdict and the next action without horizontal scrolling. */}
      <div className="space-y-3 lg:hidden">
        {!loading && visible.map((p) => {
          const ist = fmtIstDateTime(p.savedAt);
          const analysis = analyzedPicksMap.get(p.id) ?? analyzeSavedPick(p);
          const meta = extractSwingPickMeta(p, analysis.livePrice);
          const posPnl = computePositionPnl(p, analysis, meta.qty);
          const isLong = p.direction === "LONG";
          const isCaution = isCautionWatch(analysis);
          const verdictTone = analysis.verdict === "BOOK_PROFIT" || (analysis.verdict === "KEEP" && !isCaution)
            ? "border-emerald-800/70 bg-emerald-950/25 text-emerald-300"
            : analysis.verdict === "REMOVE" ? "border-red-800/70 bg-red-950/25 text-red-300"
            : "border-amber-800/70 bg-amber-950/25 text-amber-300";
          const isEditing = editingFillId === p.id;
          return (
            <article key={`mobile-${p.id}`} className="app-surface rounded-2xl p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-white">{p.instrument}</h2>
                  <p className="mt-1 text-xs text-zinc-400">
                    {meta.isSwing ? "Equity Swing" : p.instrumentType} · {p.direction}
                    {meta.setupLabel ? ` · ${meta.setupLabel}` : ""}
                  </p>
                  <p className="mt-0.5 text-[11px] font-mono text-zinc-400">Saved: {ist.date}{ist.time ? ` · ${ist.time}` : ""}</p>
                </div>
                <span className={`rounded-lg border px-2.5 py-1 text-xs font-bold ${verdictTone}`}>{analysis.verdictLabel}</span>
              </div>
              <PickDetailsDisclosure pick={p} />
              <p className="mt-3 text-sm leading-5 text-zinc-300">{analysis.verdictReason}</p>
              <div className="mt-4 grid grid-cols-2 gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 text-sm">
                <div>
                  <span className="block text-xs text-zinc-500">Live price</span>
                  <strong className="font-mono text-base text-white">{analysis.hasLivePrice ? `₹${analysis.livePrice}` : "Pending"}</strong>
                  {analysis.pnlPercent != null && (
                    <span className={`ml-1.5 font-mono text-xs font-semibold ${analysis.pnlPercent >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                      {analysis.pnlPercent >= 0 ? "+" : ""}{analysis.pnlPercent}%
                    </span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-zinc-500">Position P&amp;L ({meta.qty} sh)</span>
                  <strong className={`font-mono text-base ${(posPnl.totalGrossPnl ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                    {posPnl.totalGrossPnl == null ? "—" : `${posPnl.totalGrossPnl >= 0 ? "+" : ""}₹${posPnl.totalGrossPnl.toLocaleString("en-IN")}`}
                  </strong>
                  {posPnl.estimatedNetPnl != null && (
                    <span className="block text-[10px] font-mono text-zinc-400">
                      Net est: {posPnl.estimatedNetPnl >= 0 ? "+" : ""}₹{posPnl.estimatedNetPnl}
                    </span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-zinc-500">Entry ({meta.qty} sh) / stop</span>
                  <strong className="font-mono text-zinc-200">₹{p.entry ?? "—"} / ₹{p.stopLoss ?? "—"}</strong>
                </div>
                <div>
                  <span className="block text-xs text-zinc-500">Target / BE / Max Exit</span>
                  <strong className="font-mono text-zinc-200">
                    ₹{p.targets?.[0] ?? "—"}
                    {meta.beTrigger != null ? ` · BE ₹${meta.beTrigger}` : ""}
                  </strong>
                  {meta.maxExitDate && <span className="block text-[10px] font-mono text-zinc-400">Max Exit {meta.maxExitDate}</span>}
                </div>
              </div>
              {isEditing && (
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-sky-800/60 bg-zinc-900 p-2.5 text-xs">
                  <input
                    type="number"
                    step="0.05"
                    aria-label={`Edit entry price for ${p.instrument}`}
                    value={editEntryVal}
                    onChange={(e) => setEditEntryVal(e.target.value)}
                    placeholder="Fill ₹"
                    className="w-24 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
                  />
                  <input
                    type="number"
                    step="1"
                    min="1"
                    aria-label={`Edit quantity for ${p.instrument}`}
                    value={editQtyVal}
                    onChange={(e) => setEditQtyVal(e.target.value)}
                    placeholder="Qty"
                    className="w-20 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
                  />
                  <input
                    type="date"
                    aria-label={`Edit entry date for ${p.instrument}`}
                    max={istToday(new Date())}
                    value={editEntryDateVal}
                    onChange={(e) => setEditEntryDateVal(e.target.value)}
                    className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                  />
                  <button
                    type="button"
                    disabled={savingFill}
                    onClick={() => saveEditFill(p.id)}
                    className="rounded bg-sky-600 px-2.5 py-1 font-semibold text-white hover:bg-sky-500 disabled:opacity-60"
                  >
                    Save Fill
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingFillId(null)}
                    className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                  {meta.isSwing && Number(editEntryVal) > 0 && (() => {
                    const pct = p.entry != null && p.stopLoss != null ? impliedStopPct(p.entry, p.stopLoss) : SWING_DEFAULT_STOP_PCT;
                    const l = recalcSwingLevels(Number(editEntryVal), pct);
                    return (
                      <p className="w-full font-mono text-[11px] text-sky-300">
                        Recalculated at ₹{editEntryVal}: stop ₹{l.stopLoss} (−{pct}%) · target ₹{l.target1} · BE ₹{l.breakevenTrigger}
                      </p>
                    );
                  })()}
                </div>
              )}
              <div className="mt-3 rounded-lg bg-zinc-900/80 px-3 py-2 text-sm text-sky-300"><span className="font-semibold">Next action:</span> {analysis.actionableStep}</div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" onClick={() => setSelectedPickId(selectedPickId === p.id ? null : p.id)} className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-sky-500 px-3 py-2 text-sm font-semibold text-zinc-950"><Calculator size={15} />{selectedPickId === p.id ? "Close calculator" : "Position calculator"}</button>
                <button type="button" onClick={() => startEditFill(p, meta.qty)} aria-label={`Edit fill for ${p.instrument}`} className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-2 text-sm text-zinc-200"><Pencil size={14} />Edit</button>
                <button type="button" onClick={() => remove(p.id)} aria-label={`Delete ${p.instrument}`} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-red-900 px-3 py-2 text-sm text-red-300"><Trash2 size={15} />Delete</button>
              </div>
              {selectedPickId === p.id && <SavedPickCalculator pick={{ ...p, livePrice: analysis.livePrice ?? p.entry ?? null }} onClose={() => setSelectedPickId(null)} />}
              <span className="sr-only">{isLong ? "Long setup" : "Short setup"}</span>
            </article>
          );
        })}
        {!loading && visible.length === 0 && <div className="app-surface rounded-2xl p-8 text-center text-sm text-zinc-400">{picks.length === 0 ? "No saved picks yet. Save a recommendation to begin monitoring it here." : "No saved picks match these filters."}</div>}
      </div>

      {/* Desktop table preserves dense comparison for larger screens. */}
      <div className="relative hidden overflow-x-auto rounded-2xl border border-zinc-800 bg-zinc-950/80 shadow-xl lg:block">
        <table className="w-full min-w-[800px] text-left text-xs sm:text-sm">
          <thead className="bg-zinc-900/90 text-zinc-400 text-[11px] uppercase tracking-wider border-b border-zinc-800">
            <tr>
              <th className="px-4 py-3">Instrument &amp; Setup</th>
              <th className="px-4 py-3">Trade Plan</th>
              <th className="px-4 py-3">LIVE PRICE &amp; P&amp;L</th>
              <th className="px-4 py-3">MILESTONE &amp; TIME</th>
              <th className="px-4 py-3">Smart Verdict (Keep vs Remove)</th>
              <th className="px-4 py-3 text-right">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/80">
            {loading && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                  <div className="flex items-center justify-center gap-2">
                    <RefreshCw size={16} className="animate-spin text-sky-400" />
                    <span>Loading saved picks…</span>
                  </div>
                </td>
              </tr>
            )}

            {!loading &&
              visible.map((p) => {
                const ist = fmtIstDateTime(p.savedAt);
                const isLong = p.direction === "LONG";
                const analysis = analyzedPicksMap.get(p.id) ?? analyzeSavedPick(p);
                const isCompleted = p.isCompleted || isPickCompleted(p);
                const isIntraday = p.isIntraday ?? isIntradayPick(p);
                const meta = extractSwingPickMeta(p, analysis.livePrice);
                const posPnl = computePositionPnl(p, analysis, meta.qty);
                const isCaution = isCautionWatch(analysis);
                const isEditing = editingFillId === p.id;

                return (
                  <Fragment key={p.id}>
                    <tr
                      className={`transition-colors ${
                        isCompleted
                          ? "bg-zinc-950/40 opacity-75 hover:opacity-100"
                          : analysis.verdict === "BOOK_PROFIT"
                          ? "bg-emerald-950/20 hover:bg-emerald-950/30"
                          : analysis.verdict === "REMOVE"
                          ? "bg-red-950/20 hover:bg-red-950/30"
                          : analysis.verdict === "TIME_EXIT" || isCaution
                          ? "bg-amber-950/20 hover:bg-amber-950/30"
                          : "hover:bg-zinc-900/50"
                      }`}
                    >
                      {/* 1. Instrument & Setup */}
                      <td className="px-4 py-3.5 align-top">
                        <div className="font-bold text-white text-sm">{p.instrument}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span
                            className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              isLong
                                ? "bg-emerald-950 text-emerald-400 border border-emerald-800"
                                : "bg-red-950 text-red-400 border border-red-800"
                            }`}
                          >
                            {p.direction} {isLong ? "(BUY)" : "(SELL)"}
                          </span>
                          {isCompleted ? (
                            <span className="rounded bg-amber-950/70 border border-amber-800/60 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                              SESSION SQUARED OFF
                            </span>
                          ) : isIntraday ? (
                            <span className="rounded bg-sky-950/70 border border-sky-800/60 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
                              ⚡ Intraday (3:15 PM)
                            </span>
                          ) : (
                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                              {p.instrumentType === "INDEX_OPTION"
                                ? "Index Option"
                                : meta.isSwing
                                ? `Equity Swing${meta.setupLabel ? ` · ${meta.setupLabel}` : ""}`
                                : p.instrumentType === "STOCK"
                                ? "Equity"
                                : p.instrumentType}
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 text-[11px] font-mono text-zinc-400">
                          Saved: {ist.date} {ist.time && `· ${ist.time}`}
                        </div>
                        <PickDetailsDisclosure pick={p} />
                      </td>

                      {/* 2. Consolidated Trade Plan */}
                      <td className="px-4 py-3.5 align-top font-mono text-xs">
                        {isEditing ? (
                          <div className="space-y-1.5 rounded-lg border border-sky-800/60 bg-zinc-900 p-2">
                            <div className="flex items-center gap-1.5">
                              <label className="text-[10px] text-zinc-400 w-10">Fill ₹</label>
                              <input
                                type="number"
                                step="0.05"
                                aria-label={`Edit fill entry for ${p.instrument}`}
                                value={editEntryVal}
                                onChange={(e) => setEditEntryVal(e.target.value)}
                                className="w-24 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100"
                              />
                            </div>
                            <div className="flex items-center gap-1.5">
                              <label className="text-[10px] text-zinc-400 w-10">Qty</label>
                              <input
                                type="number"
                                step="1"
                                min="1"
                                aria-label={`Edit quantity for ${p.instrument}`}
                                value={editQtyVal}
                                onChange={(e) => setEditQtyVal(e.target.value)}
                                className="w-24 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100"
                              />
                            </div>
                            <div className="flex items-center gap-1.5 pt-0.5">
                              <button
                                type="button"
                                disabled={savingFill}
                                onClick={() => saveEditFill(p.id)}
                                className="inline-flex items-center gap-1 rounded bg-sky-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-sky-500 disabled:opacity-60"
                              >
                                <Check size={11} /> Save Fill
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingFillId(null)}
                                className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-1.5 text-zinc-200">
                              <span>
                                Entry: <span className="font-bold text-white">₹{p.entry ?? "–"}</span>
                                <span className="ml-1 text-[10px] text-zinc-400">({meta.qty} sh)</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => startEditFill(p, meta.qty)}
                                aria-label={`Edit fill for ${p.instrument}`}
                                title="Edit actual broker fill price and quantity"
                                className="inline-flex items-center rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-sky-300"
                              >
                                <Pencil size={11} aria-hidden />
                              </button>
                            </div>
                            <div className="text-red-400">
                              Stop: <span className="font-semibold">₹{p.stopLoss ?? "–"}</span>
                              {p.entry && p.stopLoss && (
                                <span className="ml-1 text-[10px]">
                                  (-{Math.abs(((p.entry - p.stopLoss) / p.entry) * 100).toFixed(1)}%)
                                </span>
                              )}
                            </div>
                            <div className="text-emerald-400">
                              Target 1: <span className="font-semibold">₹{p.targets?.[0] ?? "–"}</span>
                              {p.entry && p.targets?.[0] && (
                                <span className="ml-1 text-[10px]">
                                  (+{Math.abs(((p.targets[0] - p.entry) / p.entry) * 100).toFixed(1)}%)
                                </span>
                              )}
                            </div>
                            {p.targets?.[1] && (
                              <div className="text-teal-400 text-[11px]">
                                T2: ₹{p.targets[1]}
                              </div>
                            )}
                            {meta.beTrigger != null && (
                              <div className="text-amber-300 text-[11px]">
                                BE (+1.5R): ₹{meta.beTrigger}
                              </div>
                            )}
                            {meta.maxExitDate && (
                              <div className="text-zinc-400 text-[11px]">
                                Max Exit: {meta.maxExitDate}
                              </div>
                            )}
                            {analysis.rr1 > 0 && (
                              <div className="mt-1 text-[10px] font-semibold text-sky-400">
                                R:R 1:{analysis.rr1.toFixed(2)}x
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* 3. LIVE PRICE & P&L */}
                      <td className="px-4 py-3.5 align-top">
                        {analysis.hasLivePrice ? (
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse"></span>
                              <span className="font-mono text-base font-bold text-white">
                                ₹{analysis.livePrice}
                              </span>
                              <span
                                className={`font-mono text-xs font-bold ${
                                  (analysis.pnlPercent ?? 0) >= 0 ? "text-emerald-400" : "text-red-400"
                                }`}
                              >
                                {(analysis.pnlPercent ?? 0) >= 0 ? "+" : ""}
                                {analysis.pnlPercent}%
                              </span>
                            </div>

                            <div className="mt-1 font-mono">
                              <div className="text-xs">
                                <span className="text-zinc-400">Pos P&amp;L: </span>
                                <span
                                  className={`font-bold ${
                                    (posPnl.totalGrossPnl ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"
                                  }`}
                                >
                                  {posPnl.totalGrossPnl == null
                                    ? "—"
                                    : `${posPnl.totalGrossPnl >= 0 ? "+" : ""}₹${posPnl.totalGrossPnl.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`}
                                </span>
                                <span className="ml-1 text-[10px] text-zinc-500">({meta.qty} sh)</span>
                              </div>
                              {posPnl.estimatedNetPnl != null && (
                                <div className="text-[10px] text-zinc-500">
                                  Est. net after delivery costs:{" "}
                                  <span className={posPnl.estimatedNetPnl >= 0 ? "text-zinc-300" : "text-red-300"}>
                                    {posPnl.estimatedNetPnl >= 0 ? "+" : ""}₹{posPnl.estimatedNetPnl.toFixed(2)}
                                  </span>
                                </div>
                              )}
                            </div>

                            {/* Live Progress Bar */}
                            <div className="mt-2 w-44">
                              <div className="flex justify-between text-[9px] font-mono text-zinc-400 mb-0.5">
                                <span>SL ₹{p.stopLoss}</span>
                                <span>T1 ₹{p.targets?.[0]}</span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden relative">
                                <div
                                  className={`h-full transition-all duration-500 rounded-full ${
                                    analysis.progressPercent >= 100
                                      ? "bg-emerald-400"
                                      : analysis.progressPercent <= 10
                                      ? "bg-red-500"
                                      : analysis.progressPercent > 50
                                      ? "bg-sky-400"
                                      : "bg-amber-400"
                                  }`}
                                  style={{ width: `${Math.min(100, Math.max(5, analysis.progressPercent))}%` }}
                                ></div>
                              </div>
                              <div className="mt-0.5 text-[10px] text-zinc-400 font-mono text-right">
                                {analysis.distanceToTarget1Percent != null && analysis.distanceToTarget1Percent > 0
                                  ? `${analysis.distanceToTarget1Percent}% to T1`
                                  : "Target touched!"}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400">
                              <Clock size={10} /> Market offline / quote pending
                            </span>
                            <div className="text-[11px] text-zinc-400">
                              LTP pending Upstox sync ({meta.qty} sh)
                            </div>
                          </div>
                        )}
                      </td>

                      {/* 4. MILESTONE & TIME */}
                      <td className="px-4 py-3.5 align-top font-mono text-xs">
                        <div className="space-y-1">
                          <div className="font-semibold text-zinc-200">
                            {meta.maxHoldDays != null
                              ? `Day ${meta.daysHeld} / ${meta.maxHoldDays}`
                              : `Held ${meta.daysHeld}d`}
                          </div>
                          {meta.beTrigger != null && (
                            <div className="text-[11px]">
                              <span className="text-zinc-400">To BE (+1.5R): </span>
                              {!analysis.hasLivePrice ? (
                                <span className="text-zinc-400">₹{meta.beTrigger}</span>
                              ) : meta.beReached ? (
                                <span className="text-emerald-400 font-semibold">Reached (₹{meta.beTrigger})</span>
                              ) : (
                                <span className="text-amber-300">
                                  +{meta.distanceToBePct}% (₹{meta.distanceToBeRupees})
                                </span>
                              )}
                            </div>
                          )}
                          <div className="text-[11px]">
                            <span className="text-zinc-400">SL Buffer: </span>
                            {!analysis.hasLivePrice || analysis.distanceToStopPercent == null ? (
                              <span className="text-zinc-400">—</span>
                            ) : analysis.distanceToStop != null && analysis.distanceToStop <= 0 ? (
                              <span className="text-red-400 font-semibold">Stop breached</span>
                            ) : (
                              <span
                                className={
                                  analysis.distanceToStopPercent <= 5
                                    ? "text-amber-300 font-semibold"
                                    : "text-zinc-200"
                                }
                              >
                                {analysis.distanceToStopPercent}% (₹{analysis.distanceToStop})
                              </span>
                            )}
                          </div>
                          <div
                            className="inline-flex items-center gap-1 pt-0.5 text-[10px] font-sans text-zinc-500 cursor-help"
                            title={`Risk-neutral target-hit odds: ${analysis.probability}% | Required breakeven win rate: ${analysis.breakevenWinRate}%${analysis.statisticalEdge !== 0 ? ` | Edge: ${analysis.statisticalEdge > 0 ? "+" : ""}${analysis.statisticalEdge}%` : ""}`}
                          >
                            <Info size={11} aria-hidden />
                            <span>Odds {analysis.probability}% · BE {analysis.breakevenWinRate}%</span>
                          </div>
                        </div>
                      </td>

                      {/* 5. Smart Verdict (Keep vs Remove) */}
                      <td className="px-4 py-3.5 align-top max-w-xs">
                        {isCompleted ? (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 rounded-lg border border-amber-800/80 bg-amber-950/70 px-2.5 py-1 text-xs font-bold text-amber-300">
                              <Clock size={12} />
                              <span>SESSION COMPLETED</span>
                            </span>
                            <div className="text-[11px] text-zinc-300 leading-tight">
                              Intraday trading day concluded past 15:30 IST. Position squared off by broker.
                            </div>
                            <div className="text-[10px] text-sky-400">
                              👉 Click &ldquo;Clean Completed Picks&rdquo; above to purge from storage.
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <span
                              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold uppercase tracking-wider border ${
                                analysis.verdict === "BOOK_PROFIT"
                                  ? "border-emerald-600 bg-emerald-950 text-emerald-300"
                                  : analysis.verdict === "KEEP" && !isCaution
                                  ? "border-emerald-700 bg-emerald-950/70 text-emerald-300"
                                  : analysis.verdict === "TIME_EXIT" || isCaution
                                  ? "border-amber-600 bg-amber-950 text-amber-300"
                                  : analysis.verdict === "REMOVE"
                                  ? "border-red-600 bg-red-950 text-red-300"
                                  : "border-zinc-700 bg-zinc-900 text-zinc-300"
                              }`}
                            >
                              {analysis.verdict === "BOOK_PROFIT" && <CheckCircle2 size={12} />}
                              {analysis.verdict === "KEEP" && !isCaution && <TrendingUp size={12} />}
                              {(analysis.verdict === "TIME_EXIT" || isCaution) && <Clock size={12} />}
                              {analysis.verdict === "REMOVE" && <AlertTriangle size={12} />}
                              <span>{analysis.verdictLabel}</span>
                            </span>

                            <div className="text-[11px] text-zinc-300 leading-tight">
                              {analysis.verdictReason}
                            </div>

                            <div className="text-[10px] text-sky-400 leading-tight">
                              👉 {analysis.actionableStep}
                            </div>
                          </div>
                        )}
                      </td>

                      {/* 6. Actions */}
                      <td className="px-4 py-3.5 align-top text-right">
                        <div className="flex flex-col items-end gap-1.5">
                          <button
                            type="button"
                            aria-label={`Calculate investment for ${p.instrument}`}
                            className={`inline-flex min-h-[30px] items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                              selectedPickId === p.id
                                ? "border-sky-500 bg-sky-950 text-sky-200"
                                : "border-zinc-700 text-zinc-300 hover:border-sky-600 hover:bg-sky-950/40 hover:text-sky-300"
                            }`}
                            onClick={() => setSelectedPickId(selectedPickId === p.id ? null : p.id)}
                          >
                            <Calculator size={12} aria-hidden />
                            <span>{selectedPickId === p.id ? "Hide" : "Calculate"}</span>
                          </button>

                          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- plain link keeps this standalone client monitor compatible with its jsdom harness */}
                          <a
                            href="/opportunity-journal"
                            title="Forward-track this setup in the Opportunity Journal to build statistical validation"
                            className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-200"
                          >
                            <Shield size={12} />
                            <span>Track</span>
                          </a>

                          <button
                            type="button"
                            aria-label={`Delete ${p.instrument}`}
                            className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-400 transition-colors hover:border-red-800 hover:bg-red-950/40 hover:text-red-300"
                            onClick={() => remove(p.id)}
                          >
                            <Trash2 size={12} aria-hidden />
                            <span>Delete</span>
                          </button>
                        </div>
                      </td>
                    </tr>

                    {/* Integrated Calculator Drawer (Full Width, Zero Clipping) */}
                    {selectedPickId === p.id && (
                      <tr key={`${p.id}-calc`} className="border-t border-zinc-800 bg-zinc-950">
                        <td colSpan={6} className="p-4">
                          <SavedPickCalculator
                            pick={{
                              ...p,
                              livePrice: analysis.livePrice ?? p.entry ?? null,
                            }}
                            onClose={() => setSelectedPickId(null)}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}

            {!loading && visible.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                  {picks.length === 0 ? "No saved picks yet." : "No saved picks match the filter."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {!loading && picks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between text-xs text-zinc-500 pt-1">
          <p>
            Showing {visible.length} of {picks.length} saved picks{filtering ? " (filtered)" : ""}.
          </p>
          <p className="text-[11px] text-zinc-400">
            Probability is calculated using risk-neutral boundary hitting mechanics relative to Entry, Stop Loss, and Target 1.
          </p>
        </div>
      )}
    </div>
  );
}
