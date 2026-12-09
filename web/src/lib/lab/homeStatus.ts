// Dashboard Home's 5m lab strip: the working A or A+ setups on the two 5m lanes (5m Candle, Option Runner), or, when none is
// working, why not: the gate counts and the last scan. Pure: the caller passes the stored records and scan state.
import { istToday } from "../time.ts";
import { isFixture, type PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { ALL_ACTIVE_LANES, gradeText, isWorkingLabSetup, recordBadge, sizingText, whyNoSetupLines } from "./present.ts";
import { isLabProfile, profileOf } from "./profiles.ts";
import { labCardMoney } from "./cardMoney.ts";
import type { LabBarReadiness } from "./scanStatus.ts";

export interface HomeLabSetup {
  id: string;
  label: string; // "NIFTY 24500 CE", or the stock symbol
  badge: string; // "5m Candle · VWAP Engulfing"
  grade: string; // "Grade A+ · 88/100"
  status: string;
  premiumEntry: number | null;
  premiumStop: number | null;
  premiumT1: number | null;
  maxEntry: number | null; // Exec-V1 ceiling: highest premium that still clears 1.5x net after costs
  netAtStop: number | null; // post-tax rupees for one lot at the stop, negative (Exec-V1 formula, see cardMoney.ts)
  sizing: string;
}

export interface HomeLabStatus {
  setups: HomeLabSetup[];
  why: string[]; // gate rejections and the last scan, shown only when no setup is working
}

const premium = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n : null);

export function labHomeStatus(
  all: readonly PaperOpportunity[],
  now: Date,
  readiness: LabBarReadiness[],
  lastScanAt: string | null,
): HomeLabStatus {
  const today = istToday(now);
  const setups = all
    .filter((o) => {
      const profile = profileOf(o);
      return !isFixture(o) && isLabProfile(profile) && ALL_ACTIVE_LANES.includes(profile) && isWorkingLabSetup(o, today) && (o.grade === "A+" || o.grade === "A");
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((o): HomeLabSetup => {
      const sizing = o.labMeta?.sizing;
      const money = labCardMoney({ entry: o.entry, stop: o.stop, target1: o.target1, lotSize: sizing?.lotSize });
      return {
        id: o.id,
        label: o.optionType ? `${o.underlying} ${o.strike} ${o.optionType}` : (o.symbol ?? o.underlying),
        badge: recordBadge(o) ?? "Strategy Lab",
        grade: gradeText(o.score, o.grade) ?? `Grade ${o.grade}`,
        status: o.status.replace(/_/g, " "),
        premiumEntry: premium(o.entry),
        premiumStop: premium(o.stop),
        premiumT1: premium(o.target1),
        maxEntry: money.maxEntry,
        netAtStop: money.netAtStop,
        sizing: sizingText(sizing),
      };
    });
  return {
    setups,
    why: setups.length === 0 ? whyNoSetupLines(readiness, lastScanAt, ALL_ACTIVE_LANES) : [],
  };
}
