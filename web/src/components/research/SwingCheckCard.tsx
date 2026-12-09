"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { Bookmark, Check, Search, Trash2, AlertTriangle, CheckCircle2, Info } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { pickFromSwingPick } from "@/lib/savedPickMapping";
import type { SwingCheckEvaluation, SwingDataQuality } from "@/lib/stockV2/swingCheck";

const inr = (n: number) => `${n >= 0 ? "+" : "−"}₹${Math.abs(n).toFixed(2)}`;

// Net ₹ at target and at stop after the 2026 delivery charges (STT, exchange, SEBI, stamp, brokerage, DP, GST), from the evaluator.
export function SwingPostTaxNet({ result }: { result: Pick<SwingCheckEvaluation, "qty" | "estimatedTargetNetPnl" | "estimatedStopNetPnl" | "estimatedDeliveryCosts"> }) {
  const c = result.estimatedDeliveryCosts;
  const tile = (label: string, value: number, tone: string) => (
    <div>
      <div className="text-zinc-400">{label}</div>
      <div className={`font-mono font-semibold ${tone}`}>{result.qty > 0 ? inr(value) : "—"}</div>
      {result.qty > 0 && (
        <div className="text-[10px] text-zinc-500">
          Costs ₹{c.total.toFixed(2)} · brok ₹{c.brokerage.toFixed(2)} · DP ₹{c.dpCharge.toFixed(2)} · STT ₹{c.stt.toFixed(2)} · GST ₹{c.gst.toFixed(2)}
        </div>
      )}
    </div>
  );
  return (
    <>
      {tile("Net ₹ Profit at Target", result.estimatedTargetNetPnl, result.estimatedTargetNetPnl >= 0 ? "text-emerald-300" : "text-rose-400")}
      {tile("Net ₹ Risk at Stop-Loss", result.estimatedStopNetPnl, "text-rose-400")}
    </>
  );
}

// Data behind the levels: quote freshness, corporate-action adjustments, and the unadjusted-gap guard. Shown, never hidden.
export function SwingDataQualityRow({ dq }: { dq: SwingDataQuality }) {
  const tone = dq.quote.status === "LIVE" ? "text-emerald-300" : "text-amber-300";
  return (
    <div className="grid grid-cols-1 gap-1 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-400 sm:grid-cols-3">
      <div><span className="text-zinc-500">Quote: </span><strong className={tone}>{dq.quote.status}</strong> · {dq.quote.detail}</div>
      <div><span className="text-zinc-500">Corporate actions: </span>{dq.corporateActions.detail}</div>
      <div><span className="text-zinc-500">Price gap guard: </span><strong className={dq.unadjustedGap.flagged ? "text-rose-400" : "text-emerald-300"}>{dq.unadjustedGap.flagged ? "FAILED" : "PASS"}</strong> · {dq.unadjustedGap.detail}</div>
    </div>
  );
}

interface SavedMeta {
  id: string;
  savedAt: string;
  statusLabel: string;
}

interface SwingCheckResponse extends SwingCheckEvaluation {
  savedPick?: SavedMeta | null;
}

interface StoredSwingPick {
  id: string;
  instrument: string;
  entry?: number | null;
  stopLoss?: number | null;
  targets?: number[];
  savedAt: string;
  statusLabel: string;
  note?: string;
}

function fmtIstStamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const date = d.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  const time = d.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${date} · ${time} IST`;
}

export function SwingCheckCard() {
  const [symbol, setSymbol] = useState("");
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SwingCheckResponse | null>(null);
  const [savedList, setSavedList] = useState<StoredSwingPick[]>([]);

  const loadSavedSwingPicks = async () => {
    try {
      const r = await fetch("/api/saved-picks", { cache: "no-store" });
      if (!r.ok) return;
      const json = (await r.json()) as { picks?: StoredSwingPick[] };
      const swingOnly = (json.picks ?? []).filter((p) =>
        (p.note ?? "").toLowerCase().includes("swing-v1")
      );
      setSavedList(swingOnly);
    } catch {
      // Non-fatal UI hydration fallback
    }
  };

  useEffect(() => {
    // Initial fetch on mount only; the state update lands after the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadSavedSwingPicks();
  }, []);

  async function onCheck(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const cleaned = symbol.trim().toUpperCase();
    if (!cleaned || checking) return;
    setChecking(true);
    setError(null);
    try {
      const res = await fetch("/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: cleaned }),
      });
      const json = (await res.json().catch(() => ({}))) as Partial<SwingCheckResponse> & { error?: string };
      if (res.status === 401) {
        setError("Sign in as operator to run Swing v1 stock checks.");
        return;
      }
      if (!res.ok) {
        setError(json.error ?? `Swing check failed (${res.status})`);
        setResult(null);
        return;
      }
      setResult(json as SwingCheckResponse);
    } catch {
      setError("Network error while checking stock.");
    } finally {
      setChecking(false);
    }
  }

  async function onSaveResult() {
    if (!result || result.entryPrice <= 0 || saving) return;
    setSaving(true);
    setError(null);
    try {
      const payload = pickFromSwingPick({
        symbol: result.symbol,
        setupType: result.setupType,
        signalDate: result.signalDate,
        referenceEntry: result.entryPrice,
        qty: result.qty,
        capitalAllocated: result.capitalAllocated,
        stopLoss: result.stopLoss,
        target: result.targetPrice,
        breakevenTrigger: result.breakevenTrigger,
        maxExitDate: result.maxExitDate,
        verdict: result.verdict,
      });
      const res = await fetch("/api/saved-picks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        pick?: SavedMeta & StoredSwingPick;
        existing?: SavedMeta & StoredSwingPick;
        error?: string;
        details?: string[];
      };
      if (res.status === 409 && json.existing) {
        setResult((prev) => (prev ? { ...prev, savedPick: json.existing! } : prev));
        await loadSavedSwingPicks();
        return;
      }
      if (!res.ok) {
        setError((json.details ?? [json.error ?? "Save failed"]).join("; "));
        return;
      }
      if (json.pick) {
        setResult((prev) => (prev ? { ...prev, savedPick: json.pick! } : prev));
        await loadSavedSwingPicks();
      }
    } catch {
      setError("Network error: could not save pick.");
    } finally {
      setSaving(false);
    }
  }

  async function onRemoveSaved(id: string) {
    if (removingId) return;
    setRemovingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/saved-picks?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        setError("Could not remove saved pick.");
        return;
      }
      setSavedList((prev) => prev.filter((item) => item.id !== id));
      setResult((prev) => (prev?.savedPick?.id === id ? { ...prev, savedPick: null } : prev));
    } catch {
      setError("Network error: could not remove pick.");
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <Card className="p-5 border-sky-500/25 bg-zinc-950/75">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-white">
              Swing v1 (Mode B) Quick Checker
            </h2>
            <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
              ₹10k Delivery · 15d Cap · Paper/Research Only
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            Check any NSE equity against exact Swing v1 Mode B criteria and Upstox delivery charges.
          </p>
        </div>

        <form onSubmit={onCheck} className="flex items-center gap-2">
          <input
            type="text"
            aria-label="NSE equity symbol for Swing v1 check"
            placeholder="NSE symbol (e.g. BEL, HAL)"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            className="w-44 sm:w-52 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={checking || symbol.trim().length < 2}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-sky-400 disabled:opacity-50 transition-colors"
          >
            <Search size={13} aria-hidden />
            <span>{checking ? "Checking…" : "Check"}</span>
          </button>
        </form>
      </div>

      {error && (
        <p role="alert" className="mb-3 rounded-lg border border-red-900/60 bg-red-950/40 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold text-white">{result.symbol}</span>
              <Badge tone={result.verdict === "BUY_SETUP" ? "bull" : "warn"}>
                {result.verdict === "BUY_SETUP" ? `BUY SETUP (${result.setupType})` : "NO TRADE"}
              </Badge>
              {result.isIntradayPartial && result.intradayNotice && (
                <Badge tone="warn">{result.intradayNotice}</Badge>
              )}
              {result.savedPick && (
                <Badge tone="bull">
                  Saved · {fmtIstStamp(result.savedPick.savedAt)}
                </Badge>
              )}
              <span className="text-[11px] font-mono text-zinc-400">
                Signal {result.signalDate}
                {result.metrics.liveLtp != null ? ` · Live LTP ₹${result.metrics.liveLtp}` : ""}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {result.entryPrice > 0 && !result.savedPick && (
                <button
                  type="button"
                  onClick={onSaveResult}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-md border border-sky-600/70 bg-sky-950/60 px-3 py-1 text-xs font-medium text-sky-200 hover:bg-sky-900 disabled:opacity-60"
                >
                  <Bookmark size={12} aria-hidden />
                  <span>{saving ? "Saving…" : "Save"}</span>
                </button>
              )}
              {result.savedPick && (
                <>
                  <span className="inline-flex items-center gap-1 rounded-md border border-emerald-700/60 bg-emerald-950/50 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                    <Check size={12} aria-hidden /> Saved
                  </span>
                  <Link
                    href="/saved-picks"
                    className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                  >
                    View
                  </Link>
                  <button
                    type="button"
                    onClick={() => onRemoveSaved(result.savedPick!.id)}
                    disabled={removingId === result.savedPick.id}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-red-700/70 hover:text-red-300"
                  >
                    <Trash2 size={11} aria-hidden />
                    <span>Remove</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Mode B Levels */}
          <div className="grid grid-cols-2 sm:grid-cols-7 gap-3 text-xs border-t border-zinc-800/80 pt-3">
            <div>
              <div className="text-zinc-400">Entry ({result.qty} sh)</div>
              <div className="font-mono font-semibold text-white">
                {result.entryPrice > 0 ? `₹${result.entryPrice.toFixed(2)}` : "—"}
              </div>
            </div>
            <div>
              <div className="text-zinc-400">Stop-Loss (-{result.stopPct.toFixed(1)}%)</div>
              <div className="font-mono font-semibold text-rose-400">
                {result.stopLoss > 0 ? `₹${result.stopLoss.toFixed(2)}` : "—"}
              </div>
            </div>
            <div>
              <div className="text-zinc-400">Target ({result.riskReward}x R:R)</div>
              <div className="font-mono font-semibold text-emerald-400">
                {result.targetPrice > 0 ? `₹${result.targetPrice.toFixed(2)}` : "—"}
              </div>
            </div>
            <div>
              <div className="text-zinc-400">BE Trigger (+1.5R)</div>
              <div className="font-mono font-medium text-amber-300">
                {result.breakevenTrigger > 0 ? `₹${result.breakevenTrigger.toFixed(2)}` : "—"}
              </div>
            </div>
            <div>
              <div className="text-zinc-400">Max Hold ({result.maxHoldDays}d)</div>
              <div className="font-mono font-medium text-zinc-200">{result.maxExitDate}</div>
            </div>
            <SwingPostTaxNet result={result} />
          </div>

          <SwingDataQualityRow dq={result.dataQuality} />

          {/* Compact Last Completed EOD Verdict */}
          {result.lastCompletedEod && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-zinc-300">
                  Last Completed EOD ({result.lastCompletedEod.signalDate}):
                </span>
                <Badge tone={result.lastCompletedEod.verdict === "BUY_SETUP" ? "bull" : "neutral"}>
                  {result.lastCompletedEod.verdict === "BUY_SETUP"
                    ? `BUY SETUP (${result.lastCompletedEod.setupType})`
                    : "NO TRADE"}
                </Badge>
                <span className="font-mono text-zinc-300">
                  Close ₹{result.lastCompletedEod.entryPrice.toFixed(2)} · SL ₹{result.lastCompletedEod.stopLoss.toFixed(2)} · T ₹{result.lastCompletedEod.targetPrice.toFixed(2)}
                  {result.lastCompletedEod.volumeRatio != null
                    ? ` · Vol ${result.lastCompletedEod.volumeRatio}x`
                    : ""}
                </span>
              </div>
              <span className="text-zinc-400">{result.lastCompletedEod.summaryReason}</span>
            </div>
          )}

          {/* Read-Only Advisory Checks */}
          <div className="border-t border-zinc-800/80 pt-2.5">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-2">
              <Info size={11} aria-hidden />
              <span>Advisory Checks (Read-Only · Do Not Override Mode B Verdict)</span>
            </div>
            <div className="flex flex-wrap gap-2 text-[11px]">
              <span
                title={result.advisoryChecks.niftyTrend.detail}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 ${
                  result.advisoryChecks.niftyTrend.status === "BULLISH"
                    ? "border-emerald-800/60 bg-emerald-950/40 text-emerald-300"
                    : result.advisoryChecks.niftyTrend.status === "BEARISH"
                    ? "border-amber-800/60 bg-amber-950/40 text-amber-300"
                    : "border-zinc-700 bg-zinc-900 text-zinc-400"
                }`}
              >
                NIFTY &gt; 50 EMA: <strong>{result.advisoryChecks.niftyTrend.status}</strong>
              </span>

              <span
                title={result.advisoryChecks.emaVolume.detail}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 ${
                  result.advisoryChecks.emaVolume.status === "STRONG"
                    ? "border-emerald-800/60 bg-emerald-950/40 text-emerald-300"
                    : result.advisoryChecks.emaVolume.status === "MIXED"
                    ? "border-sky-800/60 bg-sky-950/40 text-sky-300"
                    : "border-zinc-700 bg-zinc-900 text-zinc-400"
                }`}
              >
                EMA &amp; Volume: <strong>{result.advisoryChecks.emaVolume.status}</strong>
              </span>

              <span
                title={result.advisoryChecks.liquidityWarning.detail}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 ${
                  result.advisoryChecks.liquidityWarning.severity === "OK"
                    ? "border-emerald-800/60 bg-emerald-950/40 text-emerald-300"
                    : result.advisoryChecks.liquidityWarning.severity === "CAUTION"
                    ? "border-amber-800/60 bg-amber-950/40 text-amber-300"
                    : "border-red-800/60 bg-red-950/40 text-red-300"
                }`}
              >
                Liquidity:{" "}
                <strong>
                  {result.advisoryChecks.liquidityWarning.severity}
                  {result.advisoryChecks.liquidityWarning.avgDailyValueCr != null
                    ? ` (₹${result.advisoryChecks.liquidityWarning.avgDailyValueCr} Cr/d)`
                    : ""}
                </strong>
              </span>
            </div>
          </div>

          {/* Passed / Failed Mode B Gates */}
          <div className="grid gap-2 sm:grid-cols-2 text-[11px] border-t border-zinc-800/80 pt-2.5">
            {result.passedReasons.length > 0 && (
              <ul className="space-y-1 text-emerald-300/90">
                {result.passedReasons.map((r) => (
                  <li key={r} className="flex items-start gap-1.5">
                    <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-emerald-400" />
                    <span>{r}</span>
                  </li>
                ))}
              </ul>
            )}
            {result.failedReasons.length > 0 && (
              <ul className="space-y-1 text-amber-300/90">
                {result.failedReasons.map((r) => (
                  <li key={r} className="flex items-start gap-1.5">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    <span>{r}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Saved Swing v1 Checks persisted across reloads */}
      {savedList.length > 0 && (
        <div className="mt-3 border-t border-zinc-800/80 pt-3">
          <div className="flex items-center justify-between text-[11px] text-zinc-400 mb-2">
            <span className="font-semibold uppercase tracking-wider">
              Saved Swing v1 Picks ({savedList.length})
            </span>
            <Link href="/saved-picks" className="text-sky-400 hover:text-sky-300">
              Open full Saved Picks monitor →
            </Link>
          </div>
          <div className="flex flex-wrap gap-2">
            {savedList.slice(0, 6).map((item) => (
              <div
                key={item.id}
                className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 text-xs"
              >
                <span className="font-semibold text-white">{item.instrument}</span>
                <span className="font-mono text-[11px] text-zinc-400">
                  ₹{item.entry ?? "—"} · SL ₹{item.stopLoss ?? "—"} · T ₹{item.targets?.[0] ?? "—"}
                </span>
                <span className="text-[10px] text-zinc-500">{fmtIstStamp(item.savedAt)}</span>
                <Link href="/saved-picks" className="text-[11px] text-sky-400 hover:underline">
                  View
                </Link>
                <button
                  type="button"
                  onClick={() => onRemoveSaved(item.id)}
                  disabled={removingId === item.id}
                  className="text-[11px] text-zinc-400 hover:text-red-300"
                  aria-label={`Remove saved ${item.instrument}`}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
