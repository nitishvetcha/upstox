// Phase 4+ — Production System Health Check & Operational Reliability Endpoint.
// Supports:
// 1. Keep-alive Ping (?probe=keepalive or ?probe=ping, or HEAD): minimal {"ok":true} (~11 bytes) with Cache-Control: no-store.
// 2. Liveness Probe (?probe=liveness): instant zero-I/O check for container orchestrators.
// 3. Full Readiness & Dependency Probe: cached verification of runner heartbeat, Telegram, and disk SHA-256.

import { generateHealthReport } from "./healthChecker.ts";

export const dynamic = "force-dynamic";

export async function HEAD(): Promise<Response> {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const probe = url.searchParams.get("probe");
  const forceRefresh = url.searchParams.get("refresh") === "true";

  // Minimal keep-alive payload for UptimeRobot and internal pingers (no SSR render, ~11 bytes)
  if (probe === "keepalive" || probe === "ping") {
    return new Response('{"ok":true}', {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  }

  // Fast liveness probe for container orchestrator (zero I/O, instant 200)
  if (probe === "liveness") {
    return Response.json(
      {
        status: "HEALTHY",
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const { report, statusCode } = await generateHealthReport(new Date(), forceRefresh);
  return Response.json(report, { status: statusCode, headers: { "Cache-Control": "no-store" } });
}
