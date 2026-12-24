"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Activity, BarChart3, BookOpen, BookmarkCheck, Bug, CandlestickChart, ChevronDown, ClipboardList, FlaskConical, Gauge, History,
  Layers, LayoutDashboard, Menu, Microscope, Newspaper, PiggyBank, Settings, ShieldCheck, Table2, Target, TrendingUp, X, type LucideIcon,
} from "lucide-react";
import { ADVANCED_NAV, isAdvancedRoute, PRIMARY_NAV, type NavIcon, type NavItem } from "@/lib/navigation";

const ICONS: Record<NavIcon, LucideIcon> = {
  overview: LayoutDashboard, opportunities: Target, paper: BookOpen, journal: ClipboardList, readiness: ShieldCheck,
  longTerm: TrendingUp, mutualFunds: PiggyBank, saved: BookmarkCheck, settings: Settings,
  market: Activity, chain: Table2, strategies: Layers, recommendations: Target, recommendationDebug: Bug, backtest: FlaskConical,
  walkForward: Activity, performance: BarChart3, news: Newspaper, audit: ShieldCheck, optionsResearch: Microscope,
  strategyPerformance: BarChart3, strategyValidation: CandlestickChart, strategyEvidence: ShieldCheck, stockV2: CandlestickChart,
  optionsEngine: Layers, marketHistory: CandlestickChart, optionHistory: History, systemHealth: Gauge,
};

function NavLink({ item, path }: { item: NavItem; path: string | null }) {
  const active = path === item.href;
  const Icon = ICONS[item.icon];
  return (
    <Link
      href={item.href}
      prefetch={false} // every auto-refresh would otherwise re-render all of these pages on a small server
      aria-current={active ? "page" : undefined}
      className={`group flex min-h-10 items-center gap-2.5 rounded-lg border px-2.5 py-2 text-sm ${
        active ? "border-sky-800/50 bg-sky-950/50 font-semibold text-sky-100 shadow-sm" : "border-transparent text-zinc-400 hover:border-zinc-800 hover:bg-zinc-900/80 hover:text-zinc-100"
      }`}
    >
      <Icon size={16} aria-hidden className={active ? "text-sky-400" : "text-zinc-500 group-hover:text-zinc-300"} />
      {item.title}
    </Link>
  );
}

export function Sidebar() {
  return <SidebarNav path={usePathname()} />;
}

// The route-aware nav. Takes the path as a prop so it can be rendered without the Next router (see Sidebar.dom.test.tsx).
export function SidebarNav({ path }: { path: string | null }) {
  const [open, setOpen] = useState(false);
  const [menuPath, setMenuPath] = useState(path);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Close the mobile menu after navigation. Adjusting state during render (not in an effect) avoids a cascading re-render.
  if (path !== menuPath) {
    setMenuPath(path);
    setOpen(false);
  }

  // Escape closes the mobile menu and returns focus to the menu button.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); toggleRef.current?.focus(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <nav aria-label="Main navigation" className="shrink-0 border-b border-zinc-800/80 bg-zinc-950/95 backdrop-blur-xl md:sticky md:top-0 md:h-screen md:w-60 md:overflow-y-auto md:border-b-0 md:border-r md:p-3">
      {/* Mobile bar: brand plus a menu button. Hidden on md and wider, where the sidebar is always shown. */}
      <div className="flex items-center justify-between px-2 py-1.5 md:hidden">
        <span className="flex items-center gap-2 text-sm font-semibold text-zinc-100"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-500/15 text-sky-300">OA</span> Options Analyzer</span>
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={open}
          aria-controls="site-nav-links"
          aria-label={open ? "Close navigation menu" : "Open navigation menu"}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex h-10 w-10 items-center justify-center rounded text-zinc-200 hover:bg-zinc-900"
        >
          {open ? <X size={18} aria-hidden /> : <Menu size={18} aria-hidden />}
        </button>
      </div>
      <div id="site-nav-links" className={`${open ? "flex" : "hidden"} max-h-[calc(100vh-3.5rem)] flex-col gap-1 overflow-y-auto p-2 md:flex md:max-h-none md:overflow-visible md:p-0`}>
        <div className="hidden px-2 pb-5 pt-1 md:block">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-sky-500/20 bg-sky-500/10 text-xs font-black text-sky-300">OA</span>
            <div><div className="text-sm font-semibold text-zinc-100">Options Analyzer</div><div className="text-xs text-zinc-500">Decision workspace</div></div>
          </div>
          <div className="mt-3 rounded-lg border border-emerald-900/60 bg-emerald-950/20 px-2.5 py-2 text-xs text-emerald-300">Paper research only · no broker orders</div>
        </div>
        <div className="flex flex-col gap-1">
          {PRIMARY_NAV.map((item) => <NavLink key={item.href} item={item} path={path} />)}
        </div>
        <details className="group mt-3" open={isAdvancedRoute(path)}>
          <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between rounded-lg px-2.5 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-zinc-500 hover:text-zinc-300 [&::-webkit-details-marker]:hidden">
            Advanced / Diagnostics
            <ChevronDown size={14} aria-hidden className="transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-1 flex flex-col gap-1">
            {ADVANCED_NAV.map((item) => <NavLink key={item.href} item={item} path={path} />)}
          </div>
        </details>
      </div>
    </nav>
  );
}
