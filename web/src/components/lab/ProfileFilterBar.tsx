import Link from "next/link";
import { PRIMARY_PROFILE_FILTERS, PROFILE_FILTERS, RESEARCH_PROFILE_FILTERS, type ProfileFilter } from "@/lib/lab/present";

// Plain links, so the filter is a URL (shareable, works without client JS). The disabled and negative-expectancy lanes sit
// in a collapsed research section, open only when one of them is the active view.
export function ProfileFilterBar({ basePath, active }: { basePath: string; active: ProfileFilter }) {
  const pills = (values: ReadonlyArray<ProfileFilter>) => PROFILE_FILTERS.filter((f) => values.includes(f.value));
  const link = (f: { value: ProfileFilter; label: string }) => (
    <Link
      key={f.value}
      href={`${basePath}?profile=${f.value}`}
      prefetch={false} // same reason as the sidebar links
      aria-current={active === f.value ? "page" : undefined}
      className={`rounded-full border px-3 py-1 ${active === f.value ? "border-sky-500 bg-sky-500/15 text-sky-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
    >
      {f.label}
    </Link>
  );
  return (
    <div className="space-y-2">
      <nav aria-label="Strategy profile" className="flex flex-wrap gap-2 text-sm">
        {pills(PRIMARY_PROFILE_FILTERS).map(link)}
      </nav>
      <details open={RESEARCH_PROFILE_FILTERS.includes(active)} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm">
        <summary className="cursor-pointer text-xs font-semibold text-zinc-400 hover:text-zinc-200">Research / Shadow Scanners</summary>
        <nav aria-label="Research strategy profile" className="mt-2 flex flex-wrap gap-2">
          {pills(RESEARCH_PROFILE_FILTERS).map(link)}
        </nav>
      </details>
    </div>
  );
}
