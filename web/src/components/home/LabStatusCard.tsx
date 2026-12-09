// Home's 5m lab status: the working A or A+ setup, with its premium levels and net rupees, or the gate counts that explain why none is working.
// Figures come from lib/lab/homeStatus; nothing is recomputed here.
import Link from "next/link";
import { numText } from "@/lib/displayNumbers";
import type { HomeLabSetup, HomeLabStatus } from "@/lib/lab/homeStatus";

const rupees = (n: number | null) => (n === null ? "—" : `₹${numText(n)}`);
const signedRupees = (n: number | null) => (n === null ? "—" : `${n >= 0 ? "+" : "−"}₹${numText(Math.abs(n))}`);

function SetupRow({ s }: { s: HomeLabSetup }) {
  return (
    <li className="rounded-lg border border-sky-900/60 bg-zinc-950/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-zinc-100">{s.label}</span>
        <span className="flex flex-wrap gap-2 text-xs">
          <span className="rounded bg-sky-500/15 px-2 py-0.5 font-semibold text-sky-200">{s.badge}</span>
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-300">{s.status}</span>
        </span>
      </div>
      <p className="mt-1 text-xs text-zinc-300">{s.grade}</p>
      <dl className="mt-2 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div><dt className="text-zinc-500">Max entry</dt><dd className="font-medium text-zinc-200">{rupees(s.maxEntry)}</dd></div>
        <div><dt className="text-zinc-500">Premium entry</dt><dd className="font-medium text-zinc-200">{rupees(s.premiumEntry)}</dd></div>
        <div><dt className="text-zinc-500">Premium stop · T1</dt><dd className="font-medium text-zinc-200">{rupees(s.premiumStop)} · {rupees(s.premiumT1)}</dd></div>
        <div><dt className="text-zinc-500">Net ₹ at stop (1 lot)</dt><dd className="font-medium text-rose-300">{signedRupees(s.netAtStop)}</dd></div>
      </dl>
      <p className="mt-2 text-[11px] text-zinc-500">{s.sizing}</p>
    </li>
  );
}

export function LabStatusCard({ status }: { status: HomeLabStatus }) {
  return (
    <section aria-label="5m lab status" className="flex flex-col gap-3 rounded-2xl border border-sky-900/50 bg-zinc-950/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-sky-300">5m Lab · Candle and Option Runner</p>
          <h2 className="text-sm font-semibold text-zinc-100">
            {status.setups.length > 0 ? `${status.setups.length} working A/A+ setup${status.setups.length === 1 ? "" : "s"}` : "No working A/A+ setup right now"}
          </h2>
        </div>
        <Link href="/opportunities" className="text-xs font-semibold text-sky-300 hover:text-sky-200">Open lab lanes →</Link>
      </div>

      {status.setups.length > 0 ? (
        <ul className="space-y-2">
          {status.setups.map((s) => <SetupRow key={s.id} s={s} />)}
        </ul>
      ) : (
        <div className="space-y-1 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">
          {status.why.map((line) => <p key={line}>{line}</p>)}
        </div>
      )}
    </section>
  );
}
