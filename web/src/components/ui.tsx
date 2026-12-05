import type { ReactNode } from "react";

export type Tone = "bull" | "bear" | "warn" | "neutral";

// Colour carries meaning only: green bullish/profit, red bearish/loss, amber caution.
const TONES: Record<Tone, string> = {
  bull: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400",
  bear: "border-red-500/40 bg-red-500/10 text-red-400",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-400",
  neutral: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
};

export function toneOf(label: string): Tone {
  if (label === "NO TRADE") return "neutral";
  if (/WAIT|EVENT|HIGH VOL|MOCK|PRE-OPEN|STALE/.test(label)) return "warn";
  if (/BULL|TRADE|CONNECTED|^OPEN/.test(label)) return "bull";
  if (/BEAR|ERROR/.test(label)) return "bear";
  return "neutral";
}

export function Badge({ children, tone }: { children: ReactNode; tone?: Tone }) {
  const t = tone ?? toneOf(String(children));
  return (
    <span className={`inline-flex min-h-6 items-center rounded-md border px-2 py-0.5 text-xs font-semibold tracking-wide ${TONES[t]}`}>
      {children}
    </span>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`app-surface rounded-2xl ${className}`}>{children}</section>;
}

export function Stat({
  label,
  value,
  tone,
  hint,
  sub,
}: {
  label: string;
  value: ReactNode;
  tone?: Tone;
  hint?: string;
  sub?: string;
}) {
  const color =
    tone === "bull"
      ? "text-emerald-400"
      : tone === "bear"
        ? "text-red-400"
        : tone === "warn"
          ? "text-amber-400"
          : "text-zinc-100";
  return (
    <div className="min-w-0" title={hint}>
      <div className="flex items-center gap-1 text-xs font-medium uppercase tracking-wider text-zinc-400">
        <span>{label}</span>
        {hint && (
          <span className="cursor-help text-zinc-500 hover:text-zinc-400 text-[10px]" title={hint}>
            ⓘ
          </span>
        )}
      </div>
      <div className={`mt-0.5 wrap-break-word font-mono text-base font-semibold tabular-nums ${color}`}>{value}</div>
      {sub && <div className="mt-1 truncate text-xs text-zinc-400">{sub}</div>}
    </div>
  );
}

// A missing or non-finite value shows as "—", never "NaN", "undefined" or "₹NaN".
const finite = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
export const num = (n: number | null | undefined, d = 2) =>
  finite(n) ? n.toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
export const inr = (n: number | null | undefined) => (finite(n) ? `₹${num(n)}` : "—");
export const signed = (n: number | null | undefined, d = 2) => (finite(n) ? `${n >= 0 ? "+" : ""}${num(n, d)}` : "—");

// Operational states, distinct from market tones. Text always states the status; colour only reinforces it.
export type Status = "ok" | "warn" | "error" | "stale" | "blocked" | "unknown" | "info";
const STATUS: Record<Status, string> = {
  ok: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  error: "border-red-500/50 bg-red-500/10 text-red-300",
  stale: "border-orange-500/40 bg-orange-500/10 text-orange-300",
  blocked: "border-fuchsia-500/40 bg-fuchsia-500/10 text-fuchsia-300",
  unknown: "border-zinc-600 bg-zinc-800 text-zinc-400",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-300",
};
export function StatusPill({ status, children, title }: { status: Status; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex min-h-6 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-semibold tracking-wide ${STATUS[status]}`}>
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />{children}
    </span>
  );
}

export function SectionTitle({ children, hint }: { children: ReactNode; hint?: string }) {
  return (
    <h2 className="mb-3 flex items-baseline gap-2 text-sm font-semibold uppercase tracking-[0.12em] text-zinc-300">
      {children}{hint && <span className="normal-case tracking-normal text-zinc-500" title={hint}>ⓘ</span>}
    </h2>
  );
}

export const fmtIstTs = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) + " IST" : "—";
