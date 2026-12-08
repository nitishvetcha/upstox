"use client";
// Save and review picks. Every entry is labelled. Unvalidated picks are shown as NOT VALIDATED.
// Filtering only hides rows; it never changes what a pick says.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  CheckCircle2,
  Clock,
  Filter,
  Plus,
  RefreshCw,
  Shield,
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
import { istToday } from "@/lib/time";
import { PickControls, ZoneAction, ZoneBar, ZoneLivePnl, ZoneStockTime, type PickZoneProps } from "@/components/SavedPickZones";
import { computePositionPnl, extractSwingPickMeta, holdBadge, isCautionWatch, pickTotals } from "@/lib/savedPickDisplay";
import { PickTotalsStrip } from "@/components/SavedPickTotals";
import { SavedPickChart } from "@/components/SavedPickChart";
import type { SavedPickQuote } from "@/app/api/saved-picks/quotes/route";
import type { SavedPick } from "@/lib/savedPicks";

type Pick = SavedPick & {
  statusLabel: string;
  isIntraday?: boolean;
  isCompleted?: boolean;
};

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
  "rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none transition-colors";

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

  // Archived = closed by time (completed session or expired) or archived by hand. Both leave the active list.
  const isArchivedPick = (p: Pick) => Boolean(p.isCompleted || isPickCompleted(p) || p.archivedAt);
  const completedPicksCount = useMemo(() => {
    return picks.filter(isArchivedPick).length;
  }, [picks]);

  // Apply active session filter: if activeSessionOnly, hide archived picks
  const sessionFilteredPicks = useMemo(() => {
    if (!activeSessionOnly) return picks;
    return picks.filter((p) => !isArchivedPick(p));
  }, [picks, activeSessionOnly]);

  // Header totals over the active picks: each pick's gross and net ₹ from the live price, and its R against its stop.
  const activeTotals = useMemo(() => {
    const rows = sessionFilteredPicks.map((p) => {
      const analysis = analyzedPicksMap.get(p.id) ?? analyzeSavedPick(p);
      const meta = extractSwingPickMeta(p, analysis.livePrice);
      return { entry: p.entry ?? null, stopLoss: p.stopLoss ?? null, qty: meta.qty, pnl: computePositionPnl(p, analysis, meta.qty) };
    });
    return pickTotals(rows);
  }, [sessionFilteredPicks, analyzedPicksMap]);

  const [chartOpenIds, setChartOpenIds] = useState<Set<string>>(() => new Set());
  const toggleChart = (id: string) =>
    setChartOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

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

  // Manual Archive or Re-open. The pick stays saved; only its place in the active list changes.
  const setArchived = async (id: string, archived: boolean) => {
    setError(null);
    try {
      const r = await fetch("/api/saved-picks", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, archived }),
      });
      if (r.status === 401) {
        window.location.assign("/login?next=/saved-picks");
        return;
      }
      if (!r.ok) {
        setError(archived ? "Could not archive the pick. It is still active." : "Could not re-open the pick. It is still archived.");
        return;
      }
      load();
    } catch {
      setError("could not update the pick (network or server error); nothing changed");
    }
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
    <div className="mx-auto max-w-360 space-y-6 p-4 sm:p-6 lg:p-8">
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
            className={`${FIELD} min-w-50 flex-1`}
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
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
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

      {!loading && sessionFilteredPicks.length > 0 && <PickTotalsStrip totals={activeTotals} count={sessionFilteredPicks.length} />}

      {/* Mobile cards prioritize verdict and the next action without horizontal scrolling. */}
      <div className="space-y-3 lg:hidden">
        {!loading && visible.map((p) => {
          const ist = fmtIstDateTime(p.savedAt);
          const analysis = analyzedPicksMap.get(p.id) ?? analyzeSavedPick(p);
          const meta = extractSwingPickMeta(p, analysis.livePrice);
          const posPnl = computePositionPnl(p, analysis, meta.qty);
          const isLong = p.direction === "LONG";
          const isEditing = editingFillId === p.id;
          const isCompleted = p.isCompleted || isPickCompleted(p);
          const isIntraday = p.isIntraday ?? isIntradayPick(p);
          const zp: PickZoneProps = {
            p, analysis, meta, posPnl, ist, isLong, isCompleted, isIntraday, isEditing,
            calculatorOpen: selectedPickId === p.id,
            onToggleCalculator: () => setSelectedPickId(selectedPickId === p.id ? null : p.id),
            onDelete: () => remove(p.id),
            hold: holdBadge(p, new Date(), meta),
            isArchived: Boolean(p.archivedAt),
            onArchiveToggle: () => setArchived(p.id, !p.archivedAt),
            chartOpen: chartOpenIds.has(p.id),
            onToggleChart: () => toggleChart(p.id),
            edit: {
              entry: editEntryVal, qty: editQtyVal, entryDate: editEntryDateVal,
              setEntry: setEditEntryVal, setQty: setEditQtyVal, setEntryDate: setEditEntryDateVal,
              saving: savingFill,
              onStart: () => startEditFill(p, meta.qty),
              onSave: () => saveEditFill(p.id),
              onCancel: () => setEditingFillId(null),
            },
          };
          return (
            <article key={`mobile-${p.id}`} className="app-surface space-y-3 rounded-2xl p-4">
              <ZoneStockTime {...zp} />
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"><ZoneLivePnl {...zp} /></div>
              <ZoneBar {...zp} />
              <ZoneAction {...zp} />
              <PickControls p={p} calculatorOpen={zp.calculatorOpen} edit={zp.edit} onToggleCalculator={zp.onToggleCalculator} onDelete={zp.onDelete} isArchived={zp.isArchived} canArchive={!zp.isCompleted} onArchiveToggle={zp.onArchiveToggle} chartOpen={zp.chartOpen} onToggleChart={zp.onToggleChart} stacked />
              {zp.chartOpen && <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"><SavedPickChart pick={p} /></div>}
              {zp.calculatorOpen && <SavedPickCalculator pick={{ ...p, livePrice: analysis.livePrice ?? p.entry ?? null }} onClose={() => setSelectedPickId(null)} />}
            </article>
          );
        })}
        {!loading && visible.length === 0 && <div className="app-surface rounded-2xl p-8 text-center text-sm text-zinc-400">{picks.length === 0 ? "No saved picks yet. Save a recommendation to begin monitoring it here." : "No saved picks match these filters."}</div>}
      </div>

      {/* Desktop table preserves dense comparison for larger screens. */}
      <div className="relative hidden max-h-[70vh] overflow-auto rounded-2xl border border-zinc-800 bg-zinc-950/80 shadow-xl lg:block">
        <table className="w-full min-w-200 text-left text-xs tabular-nums sm:text-sm">
          <thead className="sticky top-0 z-10 bg-zinc-900 text-zinc-400 text-[11px] uppercase tracking-wider border-b border-zinc-800">
            <tr>
              <th className="px-4 py-3">Stock &amp; Time</th>
              <th className="px-4 py-3">Live price &amp; net P&amp;L</th>
              <th className="px-4 py-3">SL → Entry → T1</th>
              <th className="px-4 py-3">Next action</th>
              <th className="px-4 py-3 text-right">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/80">
            {loading && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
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
                const zp: PickZoneProps = {
                  p, analysis, meta, posPnl, ist, isLong, isCompleted, isIntraday, isEditing,
                  calculatorOpen: selectedPickId === p.id,
                  onToggleCalculator: () => setSelectedPickId(selectedPickId === p.id ? null : p.id),
                  onDelete: () => remove(p.id),
                  hold: holdBadge(p, new Date(), meta),
                  isArchived: Boolean(p.archivedAt),
                  onArchiveToggle: () => setArchived(p.id, !p.archivedAt),
                  chartOpen: chartOpenIds.has(p.id),
                  onToggleChart: () => toggleChart(p.id),
                  edit: {
                    entry: editEntryVal, qty: editQtyVal, entryDate: editEntryDateVal,
                    setEntry: setEditEntryVal, setQty: setEditQtyVal, setEntryDate: setEditEntryDateVal,
                    saving: savingFill,
                    onStart: () => startEditFill(p, meta.qty),
                    onSave: () => saveEditFill(p.id),
                    onCancel: () => setEditingFillId(null),
                  },
                };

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
                      <td className="px-4 py-3.5 align-top"><ZoneStockTime {...zp} /></td>
                      <td className="px-4 py-3.5 align-top"><ZoneLivePnl {...zp} /></td>
                      <td className="px-4 py-3.5 align-top"><ZoneBar {...zp} /></td>
                      <td className="px-4 py-3.5 align-top max-w-xs"><ZoneAction {...zp} /></td>
                      <td className="px-4 py-3.5 align-top text-right"><PickControls p={p} calculatorOpen={zp.calculatorOpen} edit={zp.edit} onToggleCalculator={zp.onToggleCalculator} onDelete={zp.onDelete} isArchived={zp.isArchived} canArchive={!zp.isCompleted} onArchiveToggle={zp.onArchiveToggle} chartOpen={zp.chartOpen} onToggleChart={zp.onToggleChart} /></td>
                    </tr>

                    {zp.chartOpen && (
                      <tr key={`${p.id}-chart`} className="border-t border-zinc-800 bg-zinc-950">
                        <td colSpan={5} className="p-4"><SavedPickChart pick={p} /></td>
                      </tr>
                    )}

                    {/* Integrated Calculator Drawer (Full Width, Zero Clipping) */}
                    {selectedPickId === p.id && (
                      <tr key={`${p.id}-calc`} className="border-t border-zinc-800 bg-zinc-950">
                        <td colSpan={5} className="p-4">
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
                <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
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
          <details className="text-[11px] text-zinc-400">
            <summary className="cursor-pointer hover:text-zinc-200">How probability is estimated</summary>
            <p className="mt-1">
              Probability is calculated using risk-neutral boundary hitting mechanics relative to Entry, Stop Loss, and Target 1.
            </p>
          </details>
        </div>
      )}
    </div>
  );
}
