import { requireOperator } from "../../../lib/operatorSession.ts";
// Saved picks API. Stores user-selected picks in their own file. Never touches the recommendation journal.
export const dynamic = "force-dynamic";
import {
  defaultSavedPicksFile,
  loadPicks,
  savePick,
  removePick,
  updatePickFill,
  setPickArchived,
  statusLabel,
  isPickCompleted,
  isIntradayPick,
  removeCompletedPicks,
  type PickInput,
} from "../../../lib/savedPicks.ts";
import {
  checkpointSavedPicks,
  restoreSavedPicksIfMissing,
} from "../../../lib/services/savedPicksPersistence.ts";

function picksFile(): string {
  return defaultSavedPicksFile();
}

export async function GET(req: Request) {
  const __refused = requireOperator(req);
  if (__refused) return __refused;
  const file = picksFile();
  await restoreSavedPicksIfMissing(file);
  const url = new URL(req.url);
  if (url.searchParams.get("cleanCompleted") === "true") {
    const res = removeCompletedPicks(file);
    if (res.removed.length > 0) {
      await checkpointSavedPicks(res.remaining);
    }
  }
  const picks = loadPicks(file).map((p) => ({
    ...p,
    statusLabel: statusLabel(p),
    isIntraday: isIntradayPick(p),
    isCompleted: isPickCompleted(p),
  }));
  return Response.json({ picks, note: "Research records. Unvalidated picks are not profitable signals." });
}

export async function POST(request: Request) {
  const __refused = requireOperator(request);
  if (__refused) return __refused;
  let body: PickInput;
  try { body = (await request.json()) as PickInput; } catch { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
  const file = picksFile();
  await restoreSavedPicksIfMissing(file);
  const r = savePick(file, body);
  if ("duplicate" in r) return Response.json({ error: "already saved today", existing: { ...r.existing, statusLabel: statusLabel(r.existing) } }, { status: 409 });
  if (!r.ok) return Response.json({ error: "validation failed", details: r.errors }, { status: 422 });
  const checkpointed = await checkpointSavedPicks(loadPicks(file));
  return Response.json({ pick: { ...r.pick, statusLabel: statusLabel(r.pick), isIntraday: isIntradayPick(r.pick), isCompleted: isPickCompleted(r.pick) }, checkpointed }, { status: 201 });
}

export async function PATCH(request: Request) {
  const __refused = requireOperator(request);
  if (__refused) return __refused;
  let body: { id?: unknown; entry?: unknown; quantity?: unknown; stopLoss?: unknown; target?: unknown; entryDate?: unknown; archived?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) return Response.json({ error: "id required" }, { status: 400 });

  const file = picksFile();
  await restoreSavedPicksIfMissing(file);
  if (typeof body.archived === "boolean") {
    if (!setPickArchived(file, id, body.archived)) return Response.json({ error: "not found" }, { status: 404 });
    const pick = loadPicks(file).find((p) => p.id === id)!;
    const checkpointed = await checkpointSavedPicks(loadPicks(file));
    return Response.json({
      pick: { ...pick, statusLabel: statusLabel(pick), isIntraday: isIntradayPick(pick), isCompleted: isPickCompleted(pick) },
      checkpointed,
    });
  }
  const res = updatePickFill(file, id, {
    entry: body.entry !== undefined ? (body.entry === null ? null : Number(body.entry)) : undefined,
    quantity: body.quantity !== undefined ? (body.quantity === null ? null : Number(body.quantity)) : undefined,
    stopLoss: body.stopLoss !== undefined ? (body.stopLoss === null ? null : Number(body.stopLoss)) : undefined,
    target: body.target !== undefined ? (body.target === null ? null : Number(body.target)) : undefined,
    entryDate: body.entryDate !== undefined ? (typeof body.entryDate === "string" ? body.entryDate : null) : undefined,
  });
  if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
  const checkpointed = await checkpointSavedPicks(loadPicks(file));
  return Response.json({
    pick: {
      ...res.pick,
      statusLabel: statusLabel(res.pick),
      isIntraday: isIntradayPick(res.pick),
      isCompleted: isPickCompleted(res.pick),
    },
    checkpointed,
  });
}

export async function DELETE(request: Request) {
  const __refused = requireOperator(request);
  if (__refused) return __refused;
  const file = picksFile();
  await restoreSavedPicksIfMissing(file);
  const url = new URL(request.url);
  if (url.searchParams.get("purgeCompleted") === "true") {
    const result = removeCompletedPicks(file);
    if (result.removed.length > 0) {
      await checkpointSavedPicks(result.remaining);
    }
    return Response.json({
      purged: true,
      removedCount: result.removed.length,
      removedIds: result.removed.map((p) => p.id),
      remainingCount: result.remaining.length,
    });
  }
  const id = url.searchParams.get("id") ?? "";
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  const ok = removePick(file, id);
  if (ok) {
    await checkpointSavedPicks(loadPicks(file), [id]);
  }
  return ok ? Response.json({ deleted: id }) : Response.json({ error: "not found" }, { status: 404 });
}
