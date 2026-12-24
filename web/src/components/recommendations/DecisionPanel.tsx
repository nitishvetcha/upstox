import { oneLotRiskLine, type LiveDecision } from "@/lib/recommendations/decision";
import { LANE_GUIDE } from "@/lib/recommendations/exitRule";
import { ExpiresAt } from "./ExpiresAt";

const TONE = {
  BUY: { box: "border-emerald-600/70 bg-emerald-950/40", head: "text-emerald-200", title: "BUY · 1 LOT" },
  WAIT: { box: "border-sky-700/60 bg-sky-950/30", head: "text-sky-200", title: "WAIT · DO NOT BUY YET" },
  NO_TRADE: { box: "border-amber-700/60 bg-amber-950/30", head: "text-amber-200", title: "NO TRADE" },
} as const;
const STATUS_TONE: Record<string, string> = { BUY: "text-emerald-300", WAIT: "text-sky-300", "NO TRADE": "text-amber-300" };

const rupees = (n: number | null) => (n === null || !Number.isFinite(n) ? "—" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
const istStamp = (iso: string) =>
  `${new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })} IST`;

// The one answer at the top of Overview and Opportunities. It repeats the verdict the setup's own card shows.
export function DecisionPanel({ decision: d }: { decision: LiveDecision }) {
  const tone = TONE[d.state];
  const s = d.pick?.setup;
  const risk = s ? oneLotRiskLine(s, d.perTradeLimitRs) : null;
  const panel = (
    <div data-decision={d.state} className={`rounded-2xl border p-5 sm:p-6 ${tone.box}`}>
      <p className={`text-3xl font-bold ${tone.head}`}>{tone.title}</p>
      {s && (
        <p className="mt-1 text-xl font-semibold text-zinc-50">
          {s.underlying} {s.strike} {s.optionType} <span className="text-sm font-normal text-zinc-400">expiry {s.expiry ?? "—"} · {LANE_GUIDE[s.lane].name} · grade {s.grade}</span>
        </p>
      )}
      <p className="mt-2 text-sm text-zinc-200">{d.reason}</p>
      {s && d.pick && (
        <>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
            {[
              ["Price now", rupees(s.ltp)],
              ["Max entry", rupees(s.maxEntry)],
              ["Stop", rupees(s.stop)],
              ["Target", s.lane === "EXEC_V1" ? rupees(s.target1) : "Trailing stop"],
              ["1 lot", s.lotSize === null ? "—" : `${s.lotSize} qty`],
              ["Entry valid until", `${d.pick.validUntil} IST`],
            ].map(([label, value]) => (
              <div key={label}><dt className="text-xs text-zinc-400">{label}</dt><dd className="font-mono font-semibold text-zinc-50">{value}</dd></div>
            ))}
          </dl>
          {risk && <p className={`mt-3 text-sm ${risk.over ? "font-semibold text-red-300" : "text-zinc-300"}`}>{risk.text}</p>}
          <p className="mt-3 text-sm text-zinc-300"><span className="font-semibold">Exit:</span> {LANE_GUIDE[s.lane].exit}</p>
        </>
      )}
      <p className="mt-3 text-xs text-zinc-400">
        {d.scannedAt ? `Scanned ${istStamp(d.scannedAt)}` : "Scan is refreshing"} · Not proven profitable yet. You place every order yourself.
      </p>
    </div>
  );
  return (
    <section aria-label="Decision now" className="space-y-3">
      {d.state === "BUY" && d.pick ? <ExpiresAt at={d.pick.expiresAt}>{panel}</ExpiresAt> : panel}
      <details className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3" open>
        <summary className="cursor-pointer text-sm font-semibold text-zinc-200">Every index right now</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-zinc-500"><tr><th className="py-1 pr-4 font-medium">Index</th><th className="pr-4 font-medium">Status</th><th className="font-medium">Why</th></tr></thead>
            <tbody>
              {d.indexes.map((r) => (
                <tr key={r.index} className="border-t border-zinc-800">
                  <td className="py-1.5 pr-4 font-medium text-zinc-100">{r.index}</td>
                  <td className={`whitespace-nowrap pr-4 font-semibold ${STATUS_TONE[r.status] ?? "text-zinc-400"}`}>{r.status}</td>
                  <td className="text-zinc-300">{r.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-zinc-500">On expiry day, no new real-money entries from 11:30 IST.</p>
      </details>
      <details className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3">
        <summary className="cursor-pointer text-sm font-semibold text-zinc-200">Rules for each strategy</summary>
        <div className="mt-2 grid gap-3 lg:grid-cols-3">
          {Object.values(LANE_GUIDE).map((g) => (
            <div key={g.name} className="rounded-lg border border-zinc-800 p-3 text-sm text-zinc-300">
              <h3 className="font-semibold text-zinc-100">{g.tag}</h3>
              <dl className="mt-2 space-y-2">
                {[["Use", g.use], ["Entry", g.entry], ["Stop", g.stop], ["Exit", g.exit]].map(([label, value]) => (
                  <div key={label}><dt className="text-xs text-zinc-400">{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-zinc-500">Telegram messages carry the same coloured label. The 5m Candle strategy sends none, because it is paper only.</p>
      </details>
    </section>
  );
}
