export const dynamic = "force-dynamic";

// Latest persisted weekly long-term picks. 503 when the store cannot be read (the scan also refuses to run then).
import { requireOperator } from "@/lib/operatorSession";
import { isScanRunning, latestSnapshot } from "@/lib/services/longTermScanner";
import { productionStore } from "@/lib/services/longTermProduction";

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const { available, snapshot } = await latestSnapshot(productionStore);
  if (!available) return Response.json({ error: "long-term store unavailable" }, { status: 503 });
  return Response.json({ snapshot, running: isScanRunning() });
}
