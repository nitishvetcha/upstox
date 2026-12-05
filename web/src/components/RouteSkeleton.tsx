// Dark skeleton shown while a daily view's data streams in. Markup only, no data calls.
export function RouteSkeleton({ title, rows = 6 }: { title: string; rows?: number }) {
  return (
    <div className="mx-auto max-w-360 space-y-4 animate-pulse" aria-busy="true" aria-live="polite">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-zinc-200">{title}</h1>
        <span className="text-xs text-zinc-500">Loading…</span>
      </div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="h-20 rounded-xl border border-zinc-800/80 bg-zinc-900/50" />
        ))}
      </div>
      <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="h-8 rounded bg-zinc-800/70" />
        ))}
      </div>
    </div>
  );
}
