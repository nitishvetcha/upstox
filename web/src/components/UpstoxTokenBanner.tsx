"use client";

import { useEffect, useState } from "react";
import { anyMarketOpen, RECONNECT_PATH, upstoxTokenWarning } from "@/lib/services/upstoxTokenWarning";

// Non-intrusive strip shown only while NSE/MCX hours are open and the Upstox credential is unusable.
export function UpstoxTokenBanner() {
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { tokenStatus?: string } | null) => {
        if (cancelled || !body?.tokenStatus) return;
        setWarning(upstoxTokenWarning(body.tokenStatus, anyMarketOpen(new Date())));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!warning) return null;
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-400/60 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
      <span>{warning}</span>
      <a href={RECONNECT_PATH} className="font-medium underline underline-offset-2">
        Reconnect Upstox
      </a>
    </div>
  );
}
