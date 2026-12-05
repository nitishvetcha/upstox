import { SECTIONS } from "@/lib/sections";
import { PaperTradingView } from "@/components/lab/PaperTradingView";
import { parseProfileFilter } from "@/lib/lab/present";

// Static route: /paper-trading gets its own loading skeleton instead of the shared [section] fallback.
export default async function PaperTradingPage({ searchParams }: { searchParams: Promise<{ profile?: string | string[] }> }) {
  const { profile } = await searchParams;
  const title = SECTIONS.find((x) => x.slug === "paper-trading")?.title ?? "Paper Trading";
  return <PaperTradingView title={title} filter={parseProfileFilter(profile)} />;
}
