export const dynamic = "force-dynamic";

import { loadTodaySwingScan } from "../../../../lib/stockV2/swingLiveScanner.ts";
import { defaultSavedPicksFile, findSwingPickMatch, loadPicks, statusLabel } from "../../../../lib/savedPicks.ts";

export async function GET(): Promise<Response> {
  const data = loadTodaySwingScan();
  if (!data) {
    return Response.json({
      status: "NO_SETUP",
      scannedAt: null,
      signalDate: null,
      universeCount: 0,
      qualifiedCount: 0,
      pick: null,
      savedPick: null,
      reason: "No EOD swing scan has run yet today.",
    });
  }

  const matched =
    data.status === "PICK" && data.pick
      ? findSwingPickMatch(loadPicks(defaultSavedPicksFile()), data.pick)
      : null;

  return Response.json({
    ...data,
    savedPick: matched
      ? {
          id: matched.id,
          savedAt: matched.savedAt,
          validation: matched.validation,
          source: matched.source,
          statusLabel: statusLabel(matched),
        }
      : null,
  });
}
