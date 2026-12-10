"use client";
// Notes beside a fund: which NAV a purchase placed now gets (15:00 IST cut-off), and the redemption rules that change what
// the investor keeps. Display only; every date and rule comes from lib/mutualFunds.
import { useEffect, useState } from "react";
import { directSwitchName } from "@/lib/mutualFunds/alternatives";
import { ELSS_LOCK_IN_YEARS, EXIT_LOAD, exitLoadApplies, isElss } from "@/lib/mutualFunds/rules";
import { describeCutoff, navCutoffStatus } from "@/lib/mutualFunds/nav";
import { classifyPlan } from "@/lib/mutualFunds/schemes";

// `now` is for tests. Otherwise the page reads the clock and refreshes it once a minute, with no server call.
export function NavCutoffNote({ now }: { now?: Date }) {
  const [clock, setClock] = useState<Date | null>(now ?? null);
  useEffect(() => {
    if (now) return;
    setClock(new Date());
    const timer = setInterval(() => setClock(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [now]);
  const at = now ?? clock;
  if (!at) return null;
  return (
    <p className="text-xs text-sky-200">
      {describeCutoff(navCutoffStatus(at))}. Weekends and NSE holidays roll to the next trading day.
    </p>
  );
}

// Redemption and plan notes for one scheme, read from its name and category.
export function FundRuleNotes({ category, name, expenseRatioLoaded = false }: { category: string | null; name: string; expenseRatioLoaded?: boolean }) {
  const notes: string[] = [];
  if (classifyPlan(name) === "REGULAR" && !expenseRatioLoaded) {
    const twin = directSwitchName(name);
    notes.push(
      `Expense ratio is not in this data, so the drag is not quantified. Switch check: compare with ${twin ?? "its Direct plan"} before buying.`,
    );
  }
  if (isElss(category, name)) {
    notes.push(`ELSS: each SIP instalment is locked for ${ELSS_LOCK_IN_YEARS} years from its own purchase date. Nothing can be redeemed before then.`);
  } else if (exitLoadApplies(category, name)) {
    notes.push(`Exit load: ${EXIT_LOAD.rate * 100}% if redeemed within ${EXIT_LOAD.withinDays} days of purchase. Standard for equity schemes; the scheme document governs.`);
  }
  if (notes.length === 0) return null;
  return (
    <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-amber-200">
      {notes.map((n) => (
        <li key={n}>{n}</li>
      ))}
    </ul>
  );
}
