"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bookmark, Check, Trash2 } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { pickFromSwingPick } from "@/lib/savedPickMapping";

interface SwingLivePick {
  symbol: string;
  setupType: "BREAKOUT" | "PULLBACK";
  signalDate: string;
  referenceEntry: number;
  qty: number;
  capitalAllocated: number;
  stopLoss: number;
  stopPct: number;
  target: number;
  breakevenTrigger: number;
  maxExitDate: string;
  rsVsNiftyPct: number;
  volumeRatio: number;
  score: number;
  qualityLine?: string;
  regime?: string;
}

interface SavedSwingMeta {
  id: string;
  savedAt: string;
  validation?: string;
  source?: string;
  statusLabel: string;
}

interface SwingScanResult {
  status: "PICK" | "NO_SETUP";
  scannedAt: string | null;
  signalDate: string | null;
  universeCount: number;
  qualifiedCount: number;
  pick: SwingLivePick | null;
  savedPick?: SavedSwingMeta | null;
  reason?: string;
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

export function TodaySwingPickCard() {
  const [data, setData] = useState<SwingScanResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [savedMeta, setSavedMeta] = useState<SavedSwingMeta | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/swing/today", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: SwingScanResult | null) => {
        if (active) {
          setData(d);
          if (d?.savedPick) setSavedMeta(d.savedPick);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const pick = data?.pick ?? null;

  async function saveSwingPick() {
    if (!pick || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const payload = pickFromSwingPick(pick);
      const res = await fetch("/api/saved-picks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        pick?: SavedSwingMeta;
        existing?: SavedSwingMeta;
        error?: string;
        details?: string[];
      };
      if (res.status === 401) {
        setSaveError("Sign in required to save picks.");
        return;
      }
      if (res.status === 409 && json.existing) {
        setSavedMeta(json.existing);
        return;
      }
      if (!res.ok) {
        setSaveError((json.details ?? [json.error ?? "Save failed"]).join("; "));
        return;
      }
      if (json.pick) {
        setSavedMeta(json.pick);
      }
    } catch {
      setSaveError("Network error: not saved");
    } finally {
      setSaving(false);
    }
  }

  async function removeSwingPick() {
    if (!savedMeta || removing) return;
    setRemoving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/saved-picks?id=${encodeURIComponent(savedMeta.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setSaveError("Could not remove saved pick.");
        return;
      }
      setSavedMeta(null);
    } catch {
      setSaveError("Network error: not removed");
    } finally {
      setRemoving(false);
    }
  }

  const prefillHref = pick
    ? `/saved-picks?symbol=${encodeURIComponent(pick.symbol)}&capital=10000&entry=${pick.referenceEntry}&stop=${pick.stopLoss}&target=${pick.target}&setup=${encodeURIComponent(pick.setupType)}&signalDate=${encodeURIComponent(pick.signalDate)}&qty=${pick.qty}&be=${pick.breakevenTrigger}&maxExit=${encodeURIComponent(pick.maxExitDate)}`
    : "/saved-picks";

  return (
    <Card className="p-5 border-emerald-500/30 bg-emerald-950/10">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-white">
            Today&apos;s ₹10k Swing Pick (swing-v1 Mode B)
          </h2>
          <Badge tone={pick ? "bull" : "warn"}>
            {loading ? "LOADING" : pick ? pick.setupType : "NO SETUP"}
          </Badge>
          {savedMeta && (
            <Badge tone="bull">
              Saved ({savedMeta.statusLabel || "NOT VALIDATED"})
            </Badge>
          )}
        </div>
        {data?.signalDate && (
          <span className="text-xs text-zinc-400">
            Signal Date: {data.signalDate}
            {data.scannedAt ? ` · Scanned ${fmtIstStamp(data.scannedAt)}` : ""}
            {` · ${data.universeCount} stocks`}
          </span>
        )}
      </div>

      {loading ? (
        <p className="text-xs text-zinc-400">Fetching latest EOD swing scan...</p>
      ) : !pick ? (
        <p className="text-xs text-zinc-400">
          {data?.reason ?? "No stocks qualified for Swing-V1 Mode B today."}
        </p>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-4 text-xs">
              <div>
                <div className="text-zinc-400">Symbol</div>
                <div className="font-semibold text-white text-sm">{pick.symbol}</div>
              </div>
              <div>
                <div className="text-zinc-400">Entry Ref (Qty)</div>
                <div className="font-medium text-white">
                  ₹{pick.referenceEntry.toFixed(2)} ({pick.qty} sh)
                </div>
              </div>
              <div>
                <div className="text-zinc-400">Stop-Loss (-{pick.stopPct.toFixed(1)}%)</div>
                <div className="font-medium text-rose-400">₹{pick.stopLoss.toFixed(2)}</div>
              </div>
              <div>
                <div className="text-zinc-400">2.5x Target</div>
                <div className="font-medium text-emerald-400">₹{pick.target.toFixed(2)}</div>
              </div>
              <div>
                <div className="text-zinc-400">BE Trigger (+1.5R)</div>
                <div className="font-medium text-amber-300">₹{pick.breakevenTrigger.toFixed(2)}</div>
              </div>
              <div>
                <div className="text-zinc-400">15-Day Max Exit</div>
                <div className="font-medium text-zinc-200">{pick.maxExitDate}</div>
              </div>
            </div>

            {pick.qualityLine && (
              <p className="mt-3 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-300">
                <span className="font-semibold text-zinc-100">Why this pick:</span> {pick.qualityLine}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {!savedMeta ? (
                <button
                  type="button"
                  onClick={saveSwingPick}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-md border border-sky-600/70 bg-sky-950/60 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-900 disabled:opacity-60 transition-colors"
                >
                  <Bookmark size={13} aria-hidden />
                  <span>{saving ? "Saving…" : "Save to Saved Picks"}</span>
                </button>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-700/60 bg-emerald-950/60 px-3 py-1.5 text-xs font-medium text-emerald-300">
                    <Check size={13} aria-hidden />
                    <span>Saved · {fmtIstStamp(savedMeta.savedAt)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={removeSwingPick}
                    disabled={removing}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:border-red-700/70 hover:text-red-300 disabled:opacity-60 transition-colors"
                    title="Remove from Saved Picks"
                  >
                    <Trash2 size={12} aria-hidden />
                    <span>{removing ? "Removing…" : "Remove"}</span>
                  </button>
                </>
              )}

              <Link
                href={savedMeta ? "/saved-picks" : prefillHref}
                className="inline-flex items-center rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 transition-colors"
              >
                {savedMeta ? "View in Saved Picks (₹10k)" : "Open in Saved Picks (₹10k)"}
              </Link>
            </div>
          </div>

          {saveError && (
            <p role="alert" className="text-xs text-red-400">
              {saveError}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
