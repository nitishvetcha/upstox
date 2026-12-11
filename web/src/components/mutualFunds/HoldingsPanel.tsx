// Server panel for the personal holdings file. Renders nothing when .data/mf-holdings.csv is missing or has no rows.
import * as fs from "node:fs";
import * as path from "node:path";
import { mfClient } from "@/lib/mutualFunds/mfapi";
import { lotTerms, parseHoldingsCsv, schemeDrift } from "@/lib/mutualFunds/holdingsLedger";
import { istToday } from "@/lib/time";
import { HoldingsView } from "./HoldingsView";

export const HOLDINGS_FILE = path.join(process.cwd(), ".data", "mf-holdings.csv");

export async function HoldingsPanel() {
  if (!fs.existsSync(HOLDINGS_FILE)) return null;
  const { lots, errors } = parseHoldingsCsv(fs.readFileSync(HOLDINGS_FILE, "utf8"));
  if (lots.length === 0 && errors.length === 0) return null;
  // Latest NAV per scheme. A failed fetch is null: that scheme shows "NAV unavailable" and is left out of the weights.
  const navByCode = new Map<number, number | null>();
  await Promise.all([...new Set(lots.map((l) => l.schemeCode))].map(async (code) => {
    navByCode.set(code, (await mfClient.history(code).catch(() => null))?.series.at(-1)?.nav ?? null);
  }));
  const asOf = istToday(new Date());
  return <HoldingsView asOf={asOf} errors={errors} terms={lotTerms(lots, asOf)} drift={schemeDrift(lots, navByCode)} />;
}
