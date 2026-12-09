export const dynamic = "force-dynamic";

// Lets the bot child ask the Next process to persist paper-validation state right after it creates opportunities,
// instead of waiting for the next 60 s paper-cycle checkpoint. Persists only; it places nothing.
import { timingSafeEqual, createHash } from "node:crypto";
import { checkpointPaperValidationStateSerialized } from "@/lib/services/paperValidationPersistence";

function equal(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export async function POST(request: Request) {
  const token = process.env.SCHEDULER_TOKEN;
  const supplied = request.headers.get("x-scheduler-token") ?? "";
  if (!token || !supplied || !equal(token, supplied)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const ok = await checkpointPaperValidationStateSerialized();
  return Response.json({ ok }, { status: ok ? 200 : 503 });
}
