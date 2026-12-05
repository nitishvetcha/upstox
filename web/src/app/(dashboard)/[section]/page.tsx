import { notFound } from "next/navigation";
import { SECTIONS } from "@/lib/sections";
import type { UnderlyingId } from "@/lib/types";
import { isUnderlyingId } from "@/lib/services/instrumentRegistry";
import { SectionError } from "@/components/AnalysisPanels";
import { loadSection } from "@/lib/sectionLoad";
import { BacktestRunsView, MarketOverview, NewsView, OptionChainView, RecommendationView, SettingsView, StrategiesView, SystemHealthView } from "@/components/SectionViews";
import { WalkForwardView } from "@/components/WalkForwardView";
import { PaperTradingView } from "@/components/lab/PaperTradingView";
import { parseProfileFilter } from "@/lib/lab/present";

export default async function SectionPage({ params, searchParams }: PageProps<"/[section]">) {
  const { section } = await params;
  const resolvedSearchParams = await searchParams;
  const s = SECTIONS.find((x) => x.slug === section && x.slug !== "");
  if (!s) notFound();

  if (section === "paper-trading") {
    return <PaperTradingView title={s.title} filter={parseProfileFilter(resolvedSearchParams.profile)} />;
  }

  const rawIndex = (String(resolvedSearchParams.index ?? "nifty")).toLowerCase();
  const index: UnderlyingId = isUnderlyingId(rawIndex) ? rawIndex : "nifty";
  const views: Record<string, () => Promise<React.ReactNode>> = {
    market: () => MarketOverview(),
    "option-chain": () => OptionChainView({ index }),
    strategies: () => StrategiesView({ index }),
    recommendations: () => RecommendationView({ index }),
    backtest: async () => BacktestRunsView(),
    "walk-forward": async () => WalkForwardView(),
    news: () => NewsView(),
    "system-health": () => SystemHealthView(),
    settings: async () => SettingsView(),
  };
  const view = views[section];
  if (!view) notFound();
  const res = await loadSection(view);
  const body = res.ok ? res.data : <SectionError title={s.title} error={res.error} />;
  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <h1 className="text-xl font-bold text-zinc-100">{s.title}</h1>
      {body}
    </div>
  );
}
