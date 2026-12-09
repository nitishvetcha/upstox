import { LongTermTab } from "@/components/LongTermTab";

// ?symbol= comes from the Home lookup. Only a plausible NSE ticker is passed on; the API still validates it.
const SYMBOL = /^[A-Za-z0-9&-]{1,20}$/;

export default async function LongTermPage({ searchParams }: { searchParams: Promise<{ symbol?: string | string[] }> }) {
  const raw = (await searchParams).symbol;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const initialSymbol = value && SYMBOL.test(value.trim()) ? value.trim().toUpperCase() : undefined;
  return <LongTermTab initialSymbol={initialSymbol} />;
}
