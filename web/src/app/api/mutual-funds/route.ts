export const dynamic = "force-dynamic";

// Mutual fund research: scheme search, per-fund analytics and investment-plan evaluation. Read-only public data, cached in memory only.
// The raw NAV series never leaves the server; the page receives the figures derived from it.
import { requireOperator } from "@/lib/operatorSession";
import { rankSearchHits } from "@/lib/mutualFunds/alternatives";
import { checkCode, mfClient, MfInputError } from "@/lib/mutualFunds/mfapi";
import { fundReports, monthlySpotlight } from "@/lib/mutualFunds/reports";
import { checkScenarios, evaluateScenarios, HISTORY_YEARS, type MutualFundScenario } from "@/lib/mutualFunds/scenario";

const MAX_COMPARE = 3;

function failure(err: unknown): Response {
  if (err instanceof MfInputError) return Response.json({ error: err.message }, { status: 400 });
  return Response.json({ error: "mutual fund data is unavailable right now" }, { status: 502 });
}

// One request per fund: every plan, every history horizon, from one cached NAV series.
async function evaluate(request: Request): Promise<Response> {
  const parsed: unknown = await request.json().catch(() => {
    throw new MfInputError("send the plans as JSON");
  });
  const body = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { code?: unknown; scenarios?: unknown };
  const problem = checkScenarios(body.scenarios);
  if (problem) throw new MfInputError(problem);
  const code = checkCode(Number(body.code));
  const history = await mfClient.history(code);
  return Response.json({
    schemeCode: code,
    schemeName: history.meta.scheme_name,
    horizons: HISTORY_YEARS,
    results: evaluateScenarios(history.series, body.scenarios as MutualFundScenario[]),
  });
}

export async function POST(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  try {
    return await evaluate(request);
  } catch (err) {
    return failure(err);
  }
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
    return Response.json({ error: "give q, codes or spotlight" }, { status: 400 });
  } catch (err) {
    return failure(err);
  }
}
