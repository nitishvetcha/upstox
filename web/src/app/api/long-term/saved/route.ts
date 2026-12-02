export const dynamic = "force-dynamic";

// Saved long-term holdings. Explicit save, edit and delete only. GET adds live LTP and P&L after estimated delivery charges.
import { requireOperator } from "@/lib/operatorSession";
import { addHolding, listHoldings, removeHolding, updateHolding, type NewHolding } from "@/lib/services/longTermSavedStore";
import { holdingsIo } from "@/lib/services/longTermProduction";
import { resolveSymbol, stockQuote } from "@/lib/services/stockService";
import { roundTripDeliveryCharges } from "@/lib/stockV2/risk";
import { grossPnl } from "@/lib/levelRecalc";
import { istToday } from "@/lib/time";
import { ALL_LIQUID_CONSTITUENTS } from "@/lib/services/breadthConstituents.generated";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const { available, holdings } = await listHoldings(holdingsIo);
  if (!available) return Response.json({ error: "saved long-term store unavailable" }, { status: 503 });
  const rows = await Promise.all(holdings.map(async (h) => {
    const inst = await resolveSymbol(h.symbol).catch(() => null);
    const quote = inst ? await stockQuote(inst).catch(() => null) : null;
    const ltp = quote?.ltp ?? null;
    const gross = ltp != null ? grossPnl(h.entryPrice, ltp, h.quantity) : null;
    const charges = ltp != null && ltp > 0 ? roundTripDeliveryCharges("LONG", h.entryPrice, ltp, h.quantity).total : null;
    return { ...h, ltp, grossPnl: gross, deliveryChargesEst: charges, netPnl: gross != null && charges != null ? Math.round((gross - charges) * 100) / 100 : null };
  }));
  return Response.json({ holdings: rows });
}

export async function POST(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const entryPrice = num(b?.entryPrice);
  const quantity = num(b?.quantity);
  if (!b || typeof b.symbol !== "string" || entryPrice === null || entryPrice <= 0 || quantity === null || quantity <= 0) {
    return Response.json({ error: "symbol, entryPrice and quantity are required" }, { status: 400 });
  }
  const isin = ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol === b.symbol)?.isin;
  if (!isin) return Response.json({ error: "ISIN not known for this symbol" }, { status: 422 });
  const input: NewHolding = {
    symbol: b.symbol, isin, entryPrice, quantity: Math.floor(quantity),
    horizonCode: String(b.horizonCode ?? ""), horizonLabel: String(b.horizonLabel ?? ""),
    verdict: String(b.verdict ?? ""), score: num(b.score) ?? 0,
    buyZone: b.buyZone && typeof b.buyZone === "object" ? (b.buyZone as { low: number; high: number }) : null,
    reviewLevel: num(b.reviewLevel), reviewLevelBasis: typeof b.reviewLevelBasis === "string" ? b.reviewLevelBasis : null,
    reviewBufferFraction: num(b.reviewBufferFraction), reviewDate: String(b.reviewDate ?? ""),
    entryDate: typeof b.entryDate === "string" && b.entryDate ? b.entryDate : istToday(new Date()),
  };
  const res = await addHolding(holdingsIo, input, new Date());
  if (!res.ok) {
    if (res.error === "INVALID_ENTRY_DATE") return Response.json({ error: res.detail }, { status: 422 });
    return Response.json({ error: res.error }, { status: res.error === "UNAVAILABLE" ? 503 : 500 });
  }
  return Response.json({ holding: res.holding }, { status: 201 });
}

export async function PATCH(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.id !== "string") return Response.json({ error: "id required" }, { status: 400 });
  const patch: { entryPrice?: number; quantity?: number; reviewLevel?: number; entryDate?: string } = {};
  if (b.entryPrice !== undefined) {
    const v = num(b.entryPrice);
    if (v === null || v <= 0) return Response.json({ error: "entryPrice must be positive" }, { status: 400 });
    patch.entryPrice = v;
  }
  if (b.quantity !== undefined) {
    const v = num(b.quantity);
    if (v === null || v <= 0) return Response.json({ error: "quantity must be positive" }, { status: 400 });
    patch.quantity = Math.floor(v);
  }
  if (b.reviewLevel !== undefined) {
    const v = num(b.reviewLevel);
    if (v === null || v <= 0) return Response.json({ error: "reviewLevel must be positive" }, { status: 400 });
    patch.reviewLevel = v;
  }
  if (typeof b.entryDate === "string") patch.entryDate = b.entryDate;
  const res = await updateHolding(holdingsIo, b.id, patch);
  if (!res.ok) return Response.json({ error: res.error }, { status: res.error === "NOT_FOUND" ? 404 : res.error === "UNAVAILABLE" ? 503 : 500 });
  return Response.json({ holding: res.holding });
}

export async function DELETE(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  const res = await removeHolding(holdingsIo, id);
  if (!res.ok) return Response.json({ error: res.error }, { status: res.error === "NOT_FOUND" ? 404 : res.error === "UNAVAILABLE" ? 503 : 500 });
  return Response.json({ deleted: id });
}
