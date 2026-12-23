"use client";

import { useEffect, useState, type ReactNode } from "react";

// Replaces a BUY with a refresh notice once its scan is too old, so a page left open cannot keep saying BUY.
export function ExpiresAt({ at, children }: { at: string; children: ReactNode }) {
  const [expired, setExpired] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(at), Math.max(0, Date.parse(at) - Date.now()));
    return () => clearTimeout(timer);
  }, [at]);
  if (expired !== at) return <>{children}</>;
  return (
    <div role="status" className="rounded-2xl border border-amber-700/60 bg-amber-950/30 p-5">
      <p className="text-2xl font-bold text-amber-200">REFRESH BEFORE BUYING</p>
      <p className="mt-1 text-sm text-amber-100/80">This price check has expired. Refresh the page for the current answer.</p>
    </div>
  );
}
