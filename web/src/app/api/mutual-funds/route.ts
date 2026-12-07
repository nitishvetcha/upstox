export const dynamic = "force-dynamic";

// Mutual fund research: scheme search, per-fund analytics and real-NAV backtests. Read-only public data, cached in memory only.
// The raw NAV series never leaves the server; the page receives the figures derived from it.
import { requireOperator } from "@/lib/operatorSession";
import { rankSearchHits } from "@/lib/mutualFunds/alternatives";
import { checkCode, mfClient, MfInputError } from "@/lib/mutualFunds/mfapi";
import { fundReports, monthlySpotlight } from "@/lib/mutualFunds/reports";
import { checkPlan, simulatePlan, type PlanOptions, type TopUpMode } from "@/lib/mutualFunds/simulate";

const MAX_COMPARE = 3;
const TOPUP_MODES: readonly TopUpMode[] = ["NONE", "UPFRONT", "ANNUAL", "DIP"];

const num = (v: string | null, fallback: number) => (v === null || v.trim() === "" ? fallback : Number(v));

async function backtest(p: URLSearchParams): Promise<Response> {
  const code = checkCode(Number(p.get("code")));
  const years = num(p.get("years"), 5);
  const sip = num(p.get("sip"), 0);
  const lump = num(p.get("lump"), 0);
  const topUpAmount = num(p.get("topUp"), 0);
  const dipPercent = num(p.get("dip"), 5);
  const sipDay = num(p.get("sipDay"), 1);
  const topUpMode = (p.get("topUpMode") ?? "NONE") as TopUpMode;
  if (!TOPUP_MODES.includes(topUpMode)) throw new MfInputError("unknown top-up mode");

  const plans: Record<"sip" | "lumpsum" | "sipTopUp", { enabled: boolean; options: PlanOptions }> = {
    sip: { enabled: sip > 0, options: { years, monthlyAmount: sip, sipDay, topUp: { mode: "NONE", amount: 0, dipPercent } } },
    lumpsum: { enabled: lump > 0, options: { years, monthlyAmount: 0, sipDay, topUp: { mode: "UPFRONT", amount: lump, dipPercent } } },
    sipTopUp: {
      enabled: sip > 0 || topUpAmount > 0,
      options: { years, monthlyAmount: sip, sipDay, topUp: { mode: topUpMode, amount: topUpAmount, dipPercent } },
    },
  };
  for (const plan of Object.values(plans)) {
    const problem = plan.enabled ? checkPlan(plan.options) : null;
    if (problem) throw new MfInputError(problem);
  }

  const history = await mfClient.history(code);
  const run = (plan: { enabled: boolean; options: PlanOptions }) => (plan.enabled ? simulatePlan(history.series, plan.options) : null);
  return Response.json({
    schemeCode: code,
    schemeName: history.meta.scheme_name,
    years,
    results: { sip: run(plans.sip), lumpsum: run(plans.lumpsum), sipTopUp: run(plans.sipTopUp) },
  });
}

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const p = new URL(request.url).searchParams;
  try {
    if (p.has("q")) return Response.json({ results: rankSearchHits(await mfClient.search(p.get("q") ?? "")) });
    if (p.has("spotlight")) return Response.json(await monthlySpotlight());
    if (p.has("codes")) {
      const codes = (p.get("codes") ?? "").split(",").filter(Boolean).map((c) => checkCode(Number(c)));
      if (codes.length === 0 || codes.length > MAX_COMPARE) throw new MfInputError(`compare 1 to ${MAX_COMPARE} funds`);
      return Response.json({ funds: await fundReports(codes) });
    }
    if (p.has("code")) return await backtest(p);
    return Response.json({ error: "give q, codes or code" }, { status: 400 });
  } catch (err) {
    if (err instanceof MfInputError) return Response.json({ error: err.message }, { status: 400 });
    return Response.json({ error: "mutual fund data is unavailable right now" }, { status: 502 });
  }
}
