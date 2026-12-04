import Link from "next/link";
import { PROFILE_FILTERS, type ProfileFilter } from "@/lib/lab/present";

// Plain links, so the filter is a URL (shareable, works without client JS).
export function ProfileFilterBar({ basePath, active }: { basePath: string; active: ProfileFilter }) {
  return (
    <nav aria-label="Strategy profile" className="flex flex-wrap gap-2 text-sm">
      {PROFILE_FILTERS.map((f) => (
        <Link
          key={f.value}
          href={`${basePath}?profile=${f.value}`}
          aria-current={active === f.value ? "page" : undefined}
          className={`rounded-full border px-3 py-1 ${active === f.value ? "border-sky-500 bg-sky-500/15 text-sky-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
        >
          {f.label}
        </Link>
      ))}
    </nav>
  );
}
