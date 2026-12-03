export const dynamic = "force-dynamic";

import { createSession, sessionCookieHeader } from "../../../../lib/operatorSession.ts";
import { checkPinSerialized, setupPin, isValidPinFormat, browserSetupAllowed, currentRecord } from "../../../../lib/operatorPin.ts";
import { mirrorPinRecord, restorePinFromDurable } from "../../../../lib/operatorPinDurable.ts";
import { warmWorkspaceCaches } from "../../../../lib/services/warmup.ts";
import { clearIpFailures, clientIp, ipLockRemainingMs, recordIpFailure } from "../../../../lib/loginThrottle.ts";

// Operator sign-in with the 6-digit PIN. Generic errors only; the lock reveals only how long to wait.
export async function POST(req: Request) {
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) return Response.json({ error: "invalid request" }, { status: 400 });
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: "invalid request" }, { status: 400 }); }
  const pin = (body as { pin?: unknown })?.pin;
  if (!isValidPinFormat(pin)) return Response.json({ error: "Enter the 6-digit PIN." }, { status: 400 });
  const ip = clientIp(req);
  const now = Date.now();
  const ipWait = ipLockRemainingMs(ip, now);
  if (ipWait > 0) return Response.json({ error: `Too many attempts from this network. Try again in ${Math.ceil(ipWait / 60_000)} minutes.` }, { status: 429 });
  let r = await checkPinSerialized(pin, now);
  if (!r.ok && r.reason === "NOT_SET_UP" && await restorePinFromDurable()) {
    // A redeploy cleared the local file; the durable copy is the source of truth, so check against it.
    r = await checkPinSerialized(pin, now);
  }
  if (r.ok) {
    clearIpFailures(ip);
    void warmWorkspaceCaches().catch(() => {});
    return Response.json({ ok: true }, { headers: { "Set-Cookie": sessionCookieHeader(createSession()) } });
  }
  if (r.reason === "NOT_SET_UP") {
    // Production never accepts a first PIN from a browser: the operator must set OPERATOR_PIN in the environment.
    if (!browserSetupAllowed()) {
      return Response.json({ error: "The operator PIN is not configured on this server. Set OPERATOR_PIN in the Render environment variables and redeploy." }, { status: 403 });
    }
    const s = setupPin(pin);
    if (s.ok) {
      void mirrorPinRecord(currentRecord()).catch(() => false);
      void warmWorkspaceCaches().catch(() => {});
      return Response.json({ ok: true }, { headers: { "Set-Cookie": sessionCookieHeader(createSession()) } });
    }
    return Response.json({ error: "PIN is not set up. Please try again." }, { status: 503 });
  }
  if (r.reason === "LOCKED") return Response.json({ error: `Too many attempts. Try again in ${Math.ceil(r.retryAfterSec / 60)} minutes.` }, { status: 429 });
  recordIpFailure(ip, now);
  return Response.json({ error: "Wrong PIN." }, { status: 401 });
}
