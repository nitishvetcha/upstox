// The /paper-trading banner: what the fake-money account holds, and whether today's daily loss lockout is hit.
import type { VirtualAccount } from "@/lib/execution/virtualAccount";

export const VIRTUAL_ACCOUNT_HEADER = "SIMULATED PAPER ACCOUNT (FAKE MONEY · NO BROKER ORDERS)";

const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;
const tone = (n: number) => (n >= 0 ? "text-emerald-400" : "text-red-400");

export function VirtualAccountBanner({ account }: { account: VirtualAccount | null }) {
  return (
    <section aria-label="Simulated paper account" className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
      <h2 className="text-sm font-bold uppercase tracking-wider text-amber-300">{VIRTUAL_ACCOUNT_HEADER}</h2>
      {account === null ? (
        <p className="mt-2 text-sm text-zinc-300">Separate accounts: pick one profile to see its virtual cash, locked premium and daily lockout.</p>
      ) : (
        <dl className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Starting virtual capital</dt>
            <dd className="font-mono text-zinc-100">{rupees(account.startingCapital)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Available virtual cash</dt>
            <dd className="font-mono text-zinc-100">{rupees(account.availableCash)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Locked premium</dt>
            <dd className="font-mono text-zinc-100">{rupees(account.lockedPremium)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Realized net</dt>
            <dd className={`font-mono ${tone(account.realizedNet)}`}>{signed(account.realizedNet)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Unrealized net</dt>
            <dd className={`font-mono ${tone(account.unrealizedNet)}`}>{signed(account.unrealizedNet)}</dd>
          </div>
          <div className="md:col-span-2">
            <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Daily lockout (−2R / ₹5,000)</dt>
            <dd className={account.lockout.lockedOut ? "font-semibold text-red-400" : "text-zinc-100"}>
              {account.lockout.lockedOut
                ? `LOCKED OUT · ${account.lockout.reasons.join("; ")}`
                : `Open · headroom ${account.lockout.headroomR.toFixed(2)}R / ${signed(account.lockout.headroomRs)}`}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}
