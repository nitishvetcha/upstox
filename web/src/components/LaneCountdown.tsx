"use client";

import { useEffect, useState } from "react";
import { formatCountdown } from "@/lib/countdown";

// The server passes the remaining time it computed. The tick counts from mount, so the first client render matches the server.
export default function LaneCountdown({ label, msRemaining, fallback }: { label: string; msRemaining: number | null; fallback: string }) {
  const [mountedAt, setMountedAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const start = Date.now();
    setMountedAt(start);
    const t = setInterval(() => setNow(Date.now() - start), 1000);
    return () => clearInterval(t);
  }, []);
  if (msRemaining === null) return <span className="text-zinc-500">{fallback}</span>;
  const left = mountedAt === null ? msRemaining : msRemaining - now;
  return <span className="font-mono text-zinc-200">{left > 0 ? `${label} ${formatCountdown(left)}` : fallback}</span>;
}
