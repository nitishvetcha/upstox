// Swing-V1 Mode B is quarantined under Research / Shadow: its backtest is negative (2021–2026 PF 0.58, 285 trades, −0.36R),
// so the pick never sits in the actionable row. The card mounts only when the section is opened, so it does not fetch while closed.
import { TodaySwingPickCard } from "@/components/research/TodaySwingPickCard";
import { AccordionSection } from "@/components/ui/AccordionSection";

export const SWING_RESEARCH_LABEL = "RESEARCH ONLY · 2021–2026 PF 0.58";

export function ResearchOnlyBadge() {
  return (
    <span className="rounded-full border border-amber-700/60 bg-amber-950/40 px-2 py-0.5 text-[10px] font-bold tracking-wide text-amber-300">
      {SWING_RESEARCH_LABEL}
    </span>
  );
}

export function ResearchShadowSection() {
  return (
    <AccordionSection
      title="Research / Shadow: Swing-V1 Mode B pick"
      badge={<ResearchOnlyBadge />}
      summary={<span>not an actionable signal</span>}
      defaultOpen={false}
    >
      <TodaySwingPickCard />
    </AccordionSection>
  );
}
