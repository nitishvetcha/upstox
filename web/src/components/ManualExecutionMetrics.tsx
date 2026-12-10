// The four figures of the Manual execution panel. Each value stays on one line (large rupee figures such as +₹9,24,128
// used to wrap one character per line in a narrow 4-column row): two columns until xl, four from xl.
export interface ManualExecutionMetric { label: string; value: string; tone?: string }

export function ManualExecutionMetrics({ items }: { items: ManualExecutionMetric[] }) {
  return (
    <div className="grid grid-cols-2 gap-1.5 xl:grid-cols-4" data-testid="manual-execution-metrics">
      {items.map((m) => (
        <div key={m.label} className="min-w-0 rounded bg-zinc-950/40 px-2.5 py-1.5">
          <div className="text-[11px] leading-tight text-zinc-500">{m.label}</div>
          <div className={`mt-0.5 whitespace-nowrap font-mono text-xs tabular-nums ${m.tone ?? "text-zinc-200"}`}>{m.value}</div>
        </div>
      ))}
    </div>
  );
}
