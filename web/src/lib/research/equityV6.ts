// Tax-efficient equity research lanes (IS only): pure engine and cost math. The script (scripts/research/equity-v6-intraday-spreads.ts)
// loads the bars; this module decides and prices. Money in rupees; R = net rupees over the rupees risked.
import { greeks } from "../options/greeks.ts";

export const BOOK = 300_000;          // capital for both lanes
export const SLOT = 75_000;           // lane 1: notional per slot
export const MAX_SLOTS = 4;
export const SLIPPAGE = 0.0005;       // 0.05% against us on each side (lane 1)
export const ATR_MULT = 1.5;          // lane 1 stop distance
export const RVOL_MIN = 2.0;
export const OR_START = 555;          // 09:15 IST, minute of day
export const OR_END = 570;            // 09:30: the 15-minute opening range is 09:15–09:29
export const ENTRY_END = 910;         // 15:10: no entries at or after, and every position squares off here
export const RATE = 0.065;

export interface Min { m: number; ts: string; o: number; h: number; l: number; c: number; v: number }
export interface Day { day: string; o: number; h: number; l: number; c: number }

// ── Costs ──────────────────────────────────────────────────────────────────────
// Intraday equity (lane 1): brokerage ₹20 per order, STT 0.025% on sell turnover only, exchange 0.00297% and SEBI ₹10/crore
// on both sides, stamp 0.003% on buy turnover, GST 18% on brokerage + exchange + SEBI.
export function equityIntradayCharges(input: { buyTurnover: number; sellTurnover: number; orders: number }): number {
  const brokerage = 20 * input.orders;
  const stt = 0.00025 * input.sellTurnover;
  const exchange = 0.0000297 * (input.buyTurnover + input.sellTurnover);
  const sebi = 0.000001 * (input.buyTurnover + input.sellTurnover);
  const stamp = 0.00003 * input.buyTurnover;
  const gst = 0.18 * (brokerage + exchange + sebi);
  return round2(brokerage + stt + exchange + sebi + stamp + gst);
}

// Option spread (lane 2): brokerage ₹20 per order, option STT 0.15% on sell premium only (per the research brief), exchange
// 0.0503% on premium both sides, SEBI, stamp 0.003% on buy premium, GST 18%.
export function optionSpreadCharges(input: { buyTurnover: number; sellTurnover: number; orders: number }): number {
  const brokerage = 20 * input.orders;
  const stt = 0.0015 * input.sellTurnover;
  const exchange = 0.000503 * (input.buyTurnover + input.sellTurnover);
  const sebi = 0.000001 * (input.buyTurnover + input.sellTurnover);
  const stamp = 0.00003 * input.buyTurnover;
  const gst = 0.18 * (brokerage + exchange + sebi);
  return round2(brokerage + stt + exchange + sebi + stamp + gst);
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Lane 1: sector-aligned intraday opening-range breakout ──────────────────────────
export interface OrbStock { symbol: string; sector: string; days: Map<string, Min[]> }
export interface Trade {
  lane: string; symbol: string; direction: "LONG" | "SHORT"; entryTs: string; exitTs: string;
  entry: number; exit: number; qty: number; grossRs: number; costsRs: number; netRs: number; riskRs: number; grossR: number; netR: number; reason: string;
}
export interface MtmPoint { day: string; equity: number }

// 5-minute ATR14 per stock: each bucket's true range over the previous 14 buckets, keyed by "day|bucketStartMinute".
export function atr5Map(days: Map<string, Min[]>): Map<string, number> {
  const out = new Map<string, number>();
  const trs: number[] = [];
  let prevClose: number | null = null;
  for (const day of [...days.keys()].sort()) {
    const bars = days.get(day)!.filter((b) => b.m >= OR_START && b.m < ENTRY_END + 20);
    for (let start = OR_START; start < 930; start += 5) {
      const bucket = bars.filter((b) => b.m >= start && b.m < start + 5);
      if (!bucket.length) continue;
      const h = Math.max(...bucket.map((b) => b.h));
      const l = Math.min(...bucket.map((b) => b.l));
      const tr = prevClose === null ? h - l : Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
      trs.push(tr);
      prevClose = bucket[bucket.length - 1]!.c;
      if (trs.length >= 14) out.set(`${day}|${start}`, trs.slice(-14).reduce((a, b) => a + b, 0) / 14);
    }
  }
  return out;
}

// The ATR of the last completed 5-minute bucket before minute m, or null.
export function atrBefore(atr: Map<string, number>, day: string, m: number): number | null {
  const start = OR_START + 5 * Math.floor((m - OR_START) / 5) - 5;
  return atr.get(`${day}|${start}`) ?? null;
}

interface Open { symbol: string; direction: "LONG" | "SHORT"; entry: number; qty: number; stop: number; atr: number; entryTs: string }

export function runOrbLane(input: {
  stocks: OrbStock[];
  sectorDays: Map<string, Map<string, Min[]>>;   // sector name → day → minute bars of its index
  book?: number; slot?: number; maxSlots?: number;
}): { trades: Trade[]; mtm: MtmPoint[]; maxDrawdownPct: number } {
  const book = input.book ?? BOOK, slot = input.slot ?? SLOT, maxSlots = input.maxSlots ?? MAX_SLOTS;
  const dayList = [...new Set(input.stocks.flatMap((s) => [...s.days.keys()]))].sort();
  const atrBy = new Map(input.stocks.map((s) => [s.symbol, atr5Map(s.days)]));
  const history = new Map<string, number[][]>(input.stocks.map((s) => [s.symbol, []]));
  const trades: Trade[] = [];
  const mtm: MtmPoint[] = [];
  let open: Open[] = [];
  let realized = 0;
  let peak = book, maxDd = 0;

  const closeAt = (pos: Open, exitRaw: number, ts: string, reason: string) => {
    const exit = pos.direction === "LONG" ? exitRaw * (1 - SLIPPAGE) : exitRaw * (1 + SLIPPAGE);
    const sign = pos.direction === "LONG" ? 1 : -1;
    const grossRs = round2(sign * (exit - pos.entry) * pos.qty);
    const buy = pos.direction === "LONG" ? pos.entry * pos.qty : exit * pos.qty;
    const sell = pos.direction === "LONG" ? exit * pos.qty : pos.entry * pos.qty;
    const costsRs = equityIntradayCharges({ buyTurnover: buy, sellTurnover: sell, orders: 2 });
    const netRs = round2(grossRs - costsRs);
    const riskRs = round2(ATR_MULT * pos.atr * pos.qty);
    realized += netRs;
    trades.push({
      lane: "L1-ORB", symbol: pos.symbol, direction: pos.direction, entryTs: pos.entryTs, exitTs: ts, entry: pos.entry, exit: round2(exit),
      qty: pos.qty, grossRs, costsRs, netRs, riskRs, grossR: round2(grossRs / riskRs), netR: round2(netRs / riskRs), reason,
    });
  };

  for (const day of dayList) {
    const perStock = new Map<string, Map<number, Min>>();
    const cumVol = new Map<string, number[]>();
    const vwap = new Map<string, number[]>();
    const avgCum = new Map<string, number[] | null>();
    for (const s of input.stocks) {
      const bars = s.days.get(day) ?? [];
      const byM = new Map(bars.map((b) => [b.m, b]));
      perStock.set(s.symbol, byM);
      const cum: number[] = [];
      const vw: number[] = [];
      let v = 0, pv = 0;
      for (let m = OR_START; m <= 929; m++) {
        const b = byM.get(m);
        if (b) { const typical = (b.h + b.l + b.c) / 3; v += b.v; pv += typical * b.v; }
        cum.push(v);
        vw.push(v > 0 ? pv / v : NaN);
      }
      cumVol.set(s.symbol, cum);
      vwap.set(s.symbol, vw);
      const past = history.get(s.symbol)!.slice(-20);
      avgCum.set(s.symbol, past.length >= 5 ? cum.map((_, i) => past.reduce((a, d) => a + d[i]!, 0) / past.length) : null);
    }
    const sectorOr = new Map<string, { hi: number; lo: number }>();
    const sectorByM = new Map<string, Map<number, Min>>();
    for (const [sector, byDay] of input.sectorDays) {
      const bars = byDay.get(day) ?? [];
      sectorByM.set(sector, new Map(bars.map((b) => [b.m, b])));
      const range = bars.filter((b) => b.m >= OR_START && b.m < OR_END);
      if (range.length) sectorOr.set(sector, { hi: Math.max(...range.map((b) => b.h)), lo: Math.min(...range.map((b) => b.l)) });
    }
    const orOf = new Map<string, { hi: number; lo: number }>();
    for (const s of input.stocks) {
      const bars = [...(perStock.get(s.symbol)?.values() ?? [])].filter((b) => b.m >= OR_START && b.m < OR_END);
      if (bars.length) orOf.set(s.symbol, { hi: Math.max(...bars.map((b) => b.h)), lo: Math.min(...bars.map((b) => b.l)) });
    }
    const traded = new Set<string>();
    const lastClose = new Map<string, number>();

    for (let m = OR_START; m <= 929; m++) {
      // Exits first: stop hits in the bar, then the 15:10 square-off at the bar's open.
      for (const pos of [...open]) {
        const bar = perStock.get(pos.symbol)?.get(m);
        if (!bar) continue;
        const ts = bar.ts;
        let exitRaw: number | null = null, reason = "";
        if (m >= ENTRY_END) { exitRaw = bar.o; reason = "SQUARE_OFF_1510"; }
        else if (pos.direction === "LONG") {
          if (bar.o <= pos.stop) { exitRaw = bar.o; reason = "STOP_GAP"; }
          else if (bar.l <= pos.stop) { exitRaw = pos.stop; reason = "STOP_ATR"; }
        } else {
          if (bar.o >= pos.stop) { exitRaw = bar.o; reason = "STOP_GAP"; }
          else if (bar.h >= pos.stop) { exitRaw = pos.stop; reason = "STOP_ATR"; }
        }
        if (exitRaw !== null) { closeAt(pos, exitRaw, ts, reason); open = open.filter((p) => p !== pos); }
      }

      // Entries: stock and its sector both break their 15-minute range the same way, RVOL and VWAP agree, one per stock per day.
      if (m < ENTRY_END && open.length < maxSlots) {
        for (const s of input.stocks) {
          if (open.length >= maxSlots) break;
          if (traded.has(s.symbol) || open.some((p) => p.symbol === s.symbol)) continue;
          const byM = perStock.get(s.symbol)!;
          const bar = byM.get(m), prev = byM.get(m - 1);
          const or = orOf.get(s.symbol), sec = sectorOr.get(s.sector);
          const secBar = sectorByM.get(s.sector)?.get(m);
          if (!bar || !prev || !or || !sec || !secBar) continue;
          const avg = avgCum.get(s.symbol);
          if (!avg) continue;
          const i = m - OR_START;
          const rvol = avg[i]! > 0 ? cumVol.get(s.symbol)![i]! / avg[i]! : 0;
          if (rvol < RVOL_MIN) continue;
          const vw = vwap.get(s.symbol)![i]!;
          const atr = atrBefore(atrBy.get(s.symbol)!, day, m);
          if (atr === null || !(atr > 0) || !Number.isFinite(vw)) continue;
          let direction: "LONG" | "SHORT" | null = null;
          if (bar.c > or.hi && prev.c <= or.hi && secBar.c > sec.hi && bar.c > vw) direction = "LONG";
          else if (bar.c < or.lo && prev.c >= or.lo && secBar.c < sec.lo && bar.c < vw) direction = "SHORT";
          if (!direction) continue;
          const entry = direction === "LONG" ? bar.c * (1 + SLIPPAGE) : bar.c * (1 - SLIPPAGE);
          const qty = Math.floor(slot / entry);
          if (qty < 1) continue;
          const stop = direction === "LONG" ? entry - ATR_MULT * atr : entry + ATR_MULT * atr;
          open.push({ symbol: s.symbol, direction, entry, qty, stop, atr, entryTs: bar.ts });
          traded.add(s.symbol);
        }
      }

      // Mark to market at this minute and track the drawdown of the book.
      for (const s of input.stocks) { const b = perStock.get(s.symbol)?.get(m); if (b) lastClose.set(s.symbol, b.c); }
      let unreal = 0;
      for (const p of open) unreal += (p.direction === "LONG" ? 1 : -1) * ((lastClose.get(p.symbol) ?? p.entry) - p.entry) * p.qty;
      const equity = book + realized + unreal;
      peak = Math.max(peak, equity);
      maxDd = Math.max(maxDd, peak - equity);
    }
    // Anything still open after the last bar closes at its last close (none expected: the square-off runs first).
    for (const p of open) closeAt(p, lastClose.get(p.symbol) ?? p.entry, p.entryTs, "END_OF_DAY");
    open = [];
    mtm.push({ day, equity: round2(book + realized) });
    for (const s of input.stocks) {
      const bars = s.days.get(day);
      if (!bars) continue;
      const arr = history.get(s.symbol)!;
      arr.push(cumVol.get(s.symbol)!);
      if (arr.length > 20) arr.shift();
    }
  }
  return { trades, mtm, maxDrawdownPct: round2((maxDd / book) * 100) };
}

// ── Lane 2: liquid F&O stock breakouts, expressed as a debit spread ──────────────────
export interface Series { symbol: string; days: Day[] }
export interface SpreadTrade extends Trade { lot: number; strikes: [number, number]; expiry: string; holdDays: number }

// The strike step ladder used by the options runner for stocks.
export const stepFor = (spot: number) => (spot < 250 ? 2.5 : spot < 500 ? 5 : spot < 1000 ? 10 : spot < 2500 ? 20 : spot < 5000 ? 50 : 100);
const roundTo = (x: number, step: number) => Math.round(x / step) * step;

// Realised volatility of the last 20 daily log returns, annualised and clamped; 30% with too few returns.
export function realisedVol(closes: number[]): number {
  const rets = closes.slice(1).map((c, i) => Math.log(c / closes[i]!));
  if (rets.length < 10) return 0.3;
  const mean = rets.reduce((a, r) => a + r, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1));
  return Math.min(0.6, Math.max(0.15, sd * Math.sqrt(252)));
}

export function runSwingLane(input: {
  series: Series[];
  expiryOn: (day: string) => string;   // the monthly expiry on or after a day
  book?: number; maxSlots?: number; holdDaysMax?: number; minDteDays?: number;
}): { trades: SpreadTrade[]; mtm: MtmPoint[]; maxDrawdownPct: number } {
  const book = input.book ?? BOOK, maxSlots = input.maxSlots ?? MAX_SLOTS;
  const holdMax = input.holdDaysMax ?? 10, minDte = input.minDteDays ?? 14;
  const days = [...new Set(input.series.flatMap((s) => s.days.map((d) => d.day)))].sort();
  const byIdx = new Map(input.series.map((s) => [s.symbol, new Map(s.days.map((d, i) => [d.day, i]))]));
  const trades: SpreadTrade[] = [];
  const mtm: MtmPoint[] = [];
  let realized = 0, peak = book, maxDd = 0;
  type Leg = { strike: number; type: "CE" | "PE" };
  interface Pos { symbol: string; dir: "LONG" | "SHORT"; level: number; entryDay: string; entryDayIdx: number; expiry: string; lot: number;
    long: Leg; short: Leg; longAsk: number; shortBid: number; buyTurn: number; sellTurn: number; debit: number; vol: number; entrySpot: number; holdDays: number }
  let open: Pos[] = [];
  let pending = new Map<string, { dir: "LONG" | "SHORT"; level: number }>();

  const legMid = (spot: number, leg: Leg, vol: number, expiry: string, at: Date) => {
    const end = Date.parse(`${expiry}T15:30:00+05:30`);
    const t = Math.max((end - at.getTime()) / (365 * 86_400_000), 1 / (365 * 24 * 60));
    return Math.max(0.05, greeks({ spot, strike: leg.strike, tYears: t, rate: RATE, vol, type: leg.type }).price);
  };
  const at = (day: string, hm: string) => new Date(`${day}T${hm}:00+05:30`);

  for (const day of days) {
    // 1) Exits on today's close.
    for (const p of [...open]) {
      const i = byIdx.get(p.symbol)!.get(day);
      if (i === undefined) continue;
      const s = input.series.find((x) => x.symbol === p.symbol)!;
      const bar = s.days[i]!;
      p.holdDays++;
      let reason: string | null = null;
      const spotNow = bar.c;
      const longMid = legMid(spotNow, p.long, p.vol, p.expiry, at(day, "15:30"));
      const shortMid = legMid(spotNow, p.short, p.vol, p.expiry, at(day, "15:30"));
      const longBid = longMid * (1 - 0.005), shortAsk = shortMid * (1 + 0.005);
      const exitValue = longBid - shortAsk;
      if (exitValue >= 2 * p.debit) reason = "TARGET_2X";
      else if (p.dir === "LONG" && bar.c < p.level) reason = "BREAK_FAILED";
      else if (p.dir === "SHORT" && bar.c > p.level) reason = "BREAK_FAILED";
      else if (p.holdDays >= holdMax || day >= addDays(p.expiry, -1)) reason = "TIME";
      if (!reason) continue;
      const grossRs = round2((longBid - p.longAsk) * p.lot + (p.shortBid - shortAsk) * p.lot);
      const costs = optionSpreadCharges({ buyTurnover: p.buyTurn + shortAsk * p.lot, sellTurnover: p.sellTurn + longBid * p.lot, orders: 4 });
      const netRs = round2(grossRs - costs);
      const riskRs = round2(p.debit * p.lot);
      realized += netRs;
      trades.push({
        lane: "L2-SPREAD", symbol: p.symbol, direction: p.dir, entryTs: p.entryDay, exitTs: day, entry: round2(p.debit), exit: round2(exitValue),
        qty: p.lot, grossRs, costsRs: costs, netRs, riskRs, grossR: round2(grossRs / riskRs), netR: round2(netRs / riskRs), reason,
        lot: p.lot, strikes: [p.long.strike, p.short.strike], expiry: p.expiry, holdDays: p.holdDays,
      });
      open = open.filter((x) => x !== p);
    }

    // 2) Entries at today's open for signals from yesterday's close.
    for (const [symbol, sig] of [...pending]) {
      if (open.length >= maxSlots || open.some((p) => p.symbol === symbol)) continue;
      const s = input.series.find((x) => x.symbol === symbol)!;
      const i = byIdx.get(symbol)!.get(day);
      if (i === undefined) continue;
      const bar = s.days[i]!;
      const spot = bar.o;
      const step = stepFor(spot);
      const atm = roundTo(spot, step);
      const shortStrike = sig.dir === "LONG" ? roundTo(atm * 1.03, step) : roundTo(atm * 0.97, step);
      const type: "CE" | "PE" = sig.dir === "LONG" ? "CE" : "PE";
      let expiry = input.expiryOn(day);
      if (daysBetween(day, expiry) < minDte) expiry = input.expiryOn(addDays(expiry, 1));
      const closes = s.days.slice(Math.max(0, i - 20), i).map((d) => d.c);
      const vol = realisedVol(closes.length >= 2 ? closes : [spot, spot]);
      const longLeg: Leg = { strike: atm, type }, shortLeg: Leg = { strike: shortStrike, type };
      const longMid = legMid(spot, longLeg, vol, expiry, at(day, "09:15"));
      const shortMid = legMid(spot, shortLeg, vol, expiry, at(day, "09:15"));
      const longAsk = longMid * 1.005, shortBid = shortMid * 0.995;
      const debit = longAsk - shortBid;
      if (!(debit > 0.05)) { pending.delete(symbol); continue; }
      // Units sized so the premium paid is at most one slot (₹75k); real F&O lot sizes are not modelled.
      const lot = Math.max(1, Math.floor(SLOT / debit));
      open.push({
        symbol, dir: sig.dir, level: sig.level, entryDay: day, entryDayIdx: i, expiry, lot, long: longLeg, short: shortLeg,
        longAsk, shortBid, buyTurn: longAsk * lot, sellTurn: shortBid * lot, debit, vol, entrySpot: spot, holdDays: 0,
      });
      pending.delete(symbol);
    }

    // 3) Signals at today's close, taken by tomorrow's open.
    const nextPending = new Map<string, { dir: "LONG" | "SHORT"; level: number }>();
    for (const s of input.series) {
      const i = byIdx.get(s.symbol)!.get(day);
      if (i === undefined || i < 20) continue;
      if (open.some((p) => p.symbol === s.symbol)) continue;
      const prior = s.days.slice(i - 20, i);
      const hi = Math.max(...prior.map((d) => d.h)), lo = Math.min(...prior.map((d) => d.l));
      const c = s.days[i]!.c;
      if (c > hi) nextPending.set(s.symbol, { dir: "LONG", level: hi });
      else if (c < lo) nextPending.set(s.symbol, { dir: "SHORT", level: lo });
    }
    pending = nextPending;

    // 4) Mark to market at today's close.
    let unreal = 0;
    for (const p of open) {
      const i = byIdx.get(p.symbol)!.get(day);
      if (i === undefined) continue;
      const spot = input.series.find((x) => x.symbol === p.symbol)!.days[i]!.c;
      const value = legMid(spot, p.long, p.vol, p.expiry, at(day, "15:30")) - legMid(spot, p.short, p.vol, p.expiry, at(day, "15:30"));
      unreal += (value - p.debit) * p.lot;
    }
    const equity = book + realized + unreal;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    mtm.push({ day, equity: round2(equity) });
  }
  return { trades, mtm, maxDrawdownPct: round2((maxDd / book) * 100) };
}

function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T12:00:00+05:30`) + n * 86_400_000).toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00+05:30`) - Date.parse(`${a}T12:00:00+05:30`)) / 86_400_000);
}

// ── Metrics ────────────────────────────────────────────────────────────────────────
export interface LaneSummary { trades: number; winPct: number | null; grossPF: number | null; netPF: number | null; expectancyR: number | null; netRs: number; maxMtmDdPct: number }

const pf = (vals: number[]) => {
  const g = vals.filter((v) => v > 0).reduce((a, v) => a + v, 0);
  const l = -vals.filter((v) => v < 0).reduce((a, v) => a + v, 0);
  return l > 0 ? round2(g / l) : null;
};

export function summarizeLane(trades: Trade[], maxMtmDdPct: number): LaneSummary {
  const n = trades.length;
  return {
    trades: n,
    winPct: n ? round2((trades.filter((t) => t.netRs > 0).length / n) * 100) : null,
    grossPF: pf(trades.map((t) => t.grossRs)),
    netPF: pf(trades.map((t) => t.netRs)),
    expectancyR: n ? round2(trades.reduce((a, t) => a + t.netR, 0) / n) : null,
    netRs: round2(trades.reduce((a, t) => a + t.netRs, 0)),
    maxMtmDdPct,
  };
}
