// Equity-V7 research engines (IS only). Pure: the script loads bars and passes them in. RESEARCH ONLY: nothing here places
// an order. Cost and sizing helpers come from equityV6.ts so both research rounds price the same way.
import { greeks } from "../options/greeks.ts";
import {
  atr5Map, atrBefore, equityIntradayCharges, optionSpreadCharges, realisedVol, round2, stepFor, BOOK, RATE, SLIPPAGE,
  type Day, type MtmPoint, type Min, type SpreadTrade, type Trade,
} from "./equityV6.ts";

// ── Sizing ────────────────────────────────────────────────────────────────────────
export const SPREAD_MAX_RISK_RS = 3_750;   // 1.25% of the ₹3,00,000 book
export const SPREAD_ONE_LOT_CAP_RS = 5_000; // a spread whose single lot already risks more than this is skipped

// lots = max(1, floor(3750 / (netDebit × lotSize))). Skips when the lot size is unknown or one lot risks more than ₹5,000.
export function riskSizedLots(input: { netDebit: number; lotSize: number | null | undefined }): { lots: number; riskRs: number; skip: string | null } {
  const { netDebit, lotSize } = input;
  if (lotSize == null || !(lotSize > 0)) return { lots: 0, riskRs: 0, skip: "lot size unknown" };
  if (!(netDebit > 0)) return { lots: 0, riskRs: 0, skip: "no debit" };
  const perLot = netDebit * lotSize;
  if (perLot > SPREAD_ONE_LOT_CAP_RS) return { lots: 0, riskRs: 0, skip: `one lot risks ₹${Math.round(perLot)}, above ₹${SPREAD_ONE_LOT_CAP_RS}` };
  const lots = Math.max(1, Math.floor(SPREAD_MAX_RISK_RS / perLot));
  return { lots, riskRs: round2(lots * perLot), skip: null };
}

// ── Regime (lane 2) ───────────────────────────────────────────────────────────────
export interface RegimeDay { niftyAboveEma200: boolean | null; breadthPct: number | null; breadthRising10: boolean | null }

// Exponential moving average, seeded with the simple mean of the first `period` values. Null until the seed exists.
export function emaSeries(values: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const out: (number | null)[] = [];
  let prev: number | null = null;
  values.forEach((v, i) => {
    if (i < period - 1) return void out.push(null);
    prev = prev === null ? values.slice(0, period).reduce((a, b) => a + b, 0) / period : v * k + prev * (1 - k);
    out.push(prev);
  });
  return out;
}

export function regimeByDay(nifty: Day[], universe: { days: Day[] }[]): Map<string, RegimeDay> {
  const niftyEma = emaSeries(nifty.map((d) => d.c), 200);
  const counts = new Map<string, { n: number; up: number }>();
  for (const s of universe) {
    const ema = emaSeries(s.days.map((d) => d.c), 50);
    s.days.forEach((d, i) => {
      const e = ema[i];
      if (e === null || e === undefined) return;
      const cur = counts.get(d.day) ?? { n: 0, up: 0 };
      cur.n++;
      if (d.c > e) cur.up++;
      counts.set(d.day, cur);
    });
  }
  const days = nifty.map((d) => d.day);
  const breadth = new Map<string, number | null>(days.map((day) => {
    const c = counts.get(day);
    return [day, c && c.n > 0 ? (c.up / c.n) * 100 : null];
  }));
  const out = new Map<string, RegimeDay>();
  nifty.forEach((d, i) => {
    const e = niftyEma[i];
    const b = breadth.get(d.day) ?? null;
    const prior = i >= 10 ? breadth.get(days[i - 10]!) ?? null : null;
    out.set(d.day, {
      niftyAboveEma200: e === null || e === undefined ? null : d.c > e,
      breadthPct: b === null ? null : round2(b),
      breadthRising10: b !== null && prior !== null ? b > prior : null,
    });
  });
  return out;
}

// Lane 2 entry regime: NIFTY 50 above its EMA200, breadth (% of universe above EMA50) at least 60 and rising over 10 sessions.
export function regimeAllows(r: RegimeDay | undefined): boolean {
  return !!r && r.niftyAboveEma200 === true && r.breadthPct !== null && r.breadthPct >= 60 && r.breadthRising10 === true;
}

// ── Lane 1: stocks-in-play, VWAP + EMA9 reclaim ───────────────────────────────────
export const LANE1_SLOTS = 5;
export const GAP_MIN_PCT = 1.5;
export const RVOL15_MIN = 3.0;
export const STOP_ATR_MULT = 1.2;
export const TARGET_R = 2.0;
const OR15_END = 570;     // 09:30: the 15-minute opening range is 09:15–09:29
const SQUARE_OFF = 910;   // 15:10

export interface StockInPlay { symbol: string; sector: string; days: Map<string, Min[]> }

interface L1Pos { symbol: string; dir: "LONG" | "SHORT"; entry: number; qty: number; stop: number; target: number; entryTs: string; entryM: number }

// Selection at 09:30 from data to 09:29 only: |gap| ≥ 1.5% or 15-minute RVOL ≥ 3.0x, sector index moving the same way since its prior close.
export function selectStocksInPlay(input: {
  candidates: { symbol: string; sector: string; gapPct: number; rvol15: number; sectorPct: number | null }[];
  slots?: number;
}): { symbol: string; dir: "LONG" | "SHORT"; gapPct: number }[] {
  const out: { symbol: string; dir: "LONG" | "SHORT"; gapPct: number }[] = [];
  for (const c of input.candidates) {
    if (c.gapPct === 0 || c.sectorPct === null || c.sectorPct === 0) continue;
    const inPlay = Math.abs(c.gapPct) >= GAP_MIN_PCT || c.rvol15 >= RVOL15_MIN;
    const aligned = Math.sign(c.sectorPct) === Math.sign(c.gapPct);
    if (inPlay && aligned) out.push({ symbol: c.symbol, dir: c.gapPct > 0 ? "LONG" : "SHORT", gapPct: c.gapPct });
  }
  out.sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct));
  return out.slice(0, input.slots ?? LANE1_SLOTS);
}

export function runStockInPlayLane(input: {
  stocks: StockInPlay[];
  sectorDays: Map<string, Map<string, Min[]>>;
  book?: number; slots?: number;
}): { trades: Trade[]; mtm: MtmPoint[]; maxDrawdownPct: number; selectedDays: number } {
  const book = input.book ?? BOOK;
  const slots = input.slots ?? LANE1_SLOTS;
  const slot = book / slots;
  const dayList = [...new Set(input.stocks.flatMap((s) => [...s.days.keys()]))].sort();
  const atrBy = new Map(input.stocks.map((s) => [s.symbol, atr5Map(s.days)]));
  const prevClose = new Map<string, number>();
  const prevSector = new Map<string, number>();
  const openVol = new Map<string, number[]>();   // per stock: 15-minute opening volume of past sessions
  const trades: Trade[] = [];
  const mtm: MtmPoint[] = [];
  let realized = 0, peak = book, maxDd = 0, selectedDays = 0;

  for (const day of dayList) {
    const byM = new Map<string, Map<number, Min>>();
    for (const s of input.stocks) {
      const bars = s.days.get(day);
      if (bars) byM.set(s.symbol, new Map(bars.map((b) => [b.m, b])));
    }
    const secByM = new Map<string, Map<number, Min>>();
    for (const [sec, byDay] of input.sectorDays) {
      const bars = byDay.get(day);
      if (bars) secByM.set(sec, new Map(bars.map((b) => [b.m, b])));
    }

    // 09:30 selection, using only bars up to 09:29.
    const candidates: Parameters<typeof selectStocksInPlay>[0]["candidates"] = [];
    for (const s of input.stocks) {
      const m = byM.get(s.symbol);
      const pc = prevClose.get(s.symbol);
      const open = m?.get(555);
      if (!m || !open || pc === undefined) continue;
      const rangeVol = [...m.values()].filter((b) => b.m >= 555 && b.m < OR15_END).reduce((a, b) => a + b.v, 0);
      const hist = openVol.get(s.symbol) ?? [];
      const avg = hist.length >= 5 ? hist.reduce((a, b) => a + b, 0) / hist.length : null;
      const rvol15 = avg && avg > 0 ? rangeVol / avg : 0;
      const sec = secByM.get(s.sector)?.get(569);
      const sp = prevSector.get(s.sector);
      candidates.push({
        symbol: s.symbol, sector: s.sector, gapPct: ((open.o - pc) / pc) * 100, rvol15,
        sectorPct: sec && sp !== undefined ? ((sec.c - sp) / sp) * 100 : null,
      });
    }
    const picks = selectStocksInPlay({ candidates, slots });
    if (picks.length) selectedDays++;
    const selDir = new Map(picks.map((p) => [p.symbol, p.dir]));

    // Per-stock session series: typical-price VWAP and EMA9 of closes, indexed by minute − 555.
    const vwapOf = new Map<string, number[]>();
    const emaOf = new Map<string, number[]>();
    for (const s of input.stocks) {
      const m = byM.get(s.symbol);
      if (!m) continue;
      const vw: number[] = [], em: number[] = [];
      let pv = 0, v = 0, ema: number | null = null;
      for (let t = 555; t <= 929; t++) {
        const b = m.get(t);
        if (b) {
          pv += ((b.h + b.l + b.c) / 3) * b.v;
          v += b.v;
          ema = ema === null ? b.c : b.c * (2 / 10) + ema * (1 - 2 / 10); // EMA9 on 1m closes
        }
        vw.push(v > 0 ? pv / v : NaN);
        em.push(ema ?? NaN);
      }
      vwapOf.set(s.symbol, vw);
      emaOf.set(s.symbol, em);
    }

    const open: L1Pos[] = [];
    const traded = new Set<string>();
    const lastClose = new Map<string, number>();
    const realizeAt = (p: L1Pos, exitRaw: number, ts: string, reason: string) => {
      const sign = p.dir === "LONG" ? 1 : -1;
      const exit = p.dir === "LONG" ? exitRaw * (1 - SLIPPAGE) : exitRaw * (1 + SLIPPAGE);
      const grossRs = round2(sign * (exit - p.entry) * p.qty);
      const buy = p.dir === "LONG" ? p.entry * p.qty : exit * p.qty;
      const sell = p.dir === "LONG" ? exit * p.qty : p.entry * p.qty;
      const costsRs = equityIntradayCharges({ buyTurnover: buy, sellTurnover: sell, orders: 2 });
      const netRs = round2(grossRs - costsRs);
      const riskRs = round2(Math.abs(p.entry - p.stop) * p.qty);
      realized += netRs;
      trades.push({
        lane: "L1-VWAP-EMA9", symbol: p.symbol, direction: p.dir, entryTs: p.entryTs, exitTs: ts, entry: p.entry, exit: round2(exit),
        qty: p.qty, grossRs, costsRs, netRs, riskRs, grossR: round2(grossRs / riskRs), netR: round2(netRs / riskRs), reason,
      });
    };

    for (let m = 555; m <= 929; m++) {
      // Exits: square-off at 15:10 at the open; otherwise stop (gap or intrabar) and the 2R target, stop first when both trade.
      for (const p of [...open]) {
        if (m <= p.entryM) continue;
        const bar = byM.get(p.symbol)?.get(m);
        if (!bar) continue;
        let exitRaw: number | null = null, reason = "";
        if (m >= SQUARE_OFF) { exitRaw = bar.o; reason = "SQUARE_OFF_1510"; }
        else if (p.dir === "LONG") {
          if (bar.o <= p.stop) { exitRaw = bar.o; reason = "STOP_GAP"; }
          else if (bar.l <= p.stop) { exitRaw = p.stop; reason = "STOP"; }
          else if (bar.h >= p.target) { exitRaw = p.target; reason = "TARGET_2R"; }
        } else {
          if (bar.o >= p.stop) { exitRaw = bar.o; reason = "STOP_GAP"; }
          else if (bar.h >= p.stop) { exitRaw = p.stop; reason = "STOP"; }
          else if (bar.l <= p.target) { exitRaw = p.target; reason = "TARGET_2R"; }
        }
        if (exitRaw !== null) {
          realizeAt(p, exitRaw, bar.ts, reason);
          open.splice(open.indexOf(p), 1);
        }
      }

      // Entries: after 09:30, the first bar that reclaims both VWAP and EMA9 from a pullback in the last five bars.
      if (m >= OR15_END && m < SQUARE_OFF) {
        for (const [symbol, dir] of selDir) {
          if (traded.has(symbol) || open.some((p) => p.symbol === symbol)) continue;
          const m1 = byM.get(symbol);
          const bar = m1?.get(m);
          const vw = vwapOf.get(symbol)?.[m - 555];
          const em = emaOf.get(symbol)?.[m - 555];
          if (!bar || vw === undefined || em === undefined || !Number.isFinite(vw) || !Number.isFinite(em)) continue;
          const last5 = [m - 4, m - 3, m - 2, m - 1, m].map((t) => m1?.get(t)).filter((b): b is Min => !!b);
          const level = dir === "LONG" ? Math.max(vw, em) : Math.min(vw, em);
          const pulled = dir === "LONG" ? Math.min(...last5.map((b) => b.l)) <= level : Math.max(...last5.map((b) => b.h)) >= level;
          const reclaimed = dir === "LONG" ? bar.c > level && bar.c > bar.o : bar.c < level && bar.c < bar.o;
          if (!pulled || !reclaimed) continue;
          const atr = atrBefore(atrBy.get(symbol)!, day, m);
          if (atr === null || !(atr > 0)) continue;
          const entry = dir === "LONG" ? bar.c * (1 + SLIPPAGE) : bar.c * (1 - SLIPPAGE);
          const qty = Math.floor(slot / entry);
          if (qty < 1) continue;
          const risk = STOP_ATR_MULT * atr;
          const stop = dir === "LONG" ? entry - risk : entry + risk;
          const target = dir === "LONG" ? entry + TARGET_R * risk : entry - TARGET_R * risk;
          open.push({ symbol, dir, entry, qty, stop, target, entryTs: bar.ts, entryM: m });
          traded.add(symbol);
        }
      }

      // Mark to market at this minute; the drawdown of the book is tracked minute by minute.
      for (const s of input.stocks) { const b = byM.get(s.symbol)?.get(m); if (b) lastClose.set(s.symbol, b.c); }
      let unreal = 0;
      for (const p of open) unreal += (p.dir === "LONG" ? 1 : -1) * ((lastClose.get(p.symbol) ?? p.entry) - p.entry) * p.qty;
      const equity = book + realized + unreal;
      peak = Math.max(peak, equity);
      maxDd = Math.max(maxDd, peak - equity);
    }
    for (const p of open) realizeAt(p, lastClose.get(p.symbol) ?? p.entry, p.entryTs, "END_OF_DAY");
    open.length = 0;
    mtm.push({ day, equity: round2(book + realized) });

    // Carry the day forward for the next session's selection.
    for (const s of input.stocks) {
      const bars = s.days.get(day);
      if (!bars || bars.length === 0) continue;
      prevClose.set(s.symbol, bars[bars.length - 1]!.c);
      const rangeVol = bars.filter((b) => b.m >= 555 && b.m < OR15_END).reduce((a, b) => a + b.v, 0);
      const hist = openVol.get(s.symbol) ?? [];
      hist.push(rangeVol);
      if (hist.length > 20) hist.shift();
      openVol.set(s.symbol, hist);
    }
    for (const [sec, byDay] of input.sectorDays) {
      const bars = byDay.get(day);
      if (bars && bars.length) prevSector.set(sec, bars[bars.length - 1]!.c);
    }
  }
  return { trades, mtm, maxDrawdownPct: round2((maxDd / book) * 100), selectedDays };
}

// ── Lane 2: risk-sized debit spreads, regime and earnings gated ───────────────────
export interface SpreadSeries { symbol: string; days: Day[] }
export interface Lane2Input {
  series: SpreadSeries[];
  regime: Map<string, RegimeDay>;
  expiryOn: (day: string) => string;
  lotSize: (symbol: string) => number | null;
  // true = inside the ±3-session earnings window; null = the calendar does not cover this symbol/day (fail closed: no entry).
  blackout: (symbol: string, day: string) => boolean | null;
  book?: number; slots?: number; holdDays?: number; minDte?: number;
}
export interface Lane2Result { trades: SpreadTrade[]; mtm: MtmPoint[]; maxDrawdownPct: number; skipped: Record<string, number> }

export function runRiskSizedSpreadLane(input: Lane2Input): Lane2Result {
  const book = input.book ?? BOOK;
  const slots = input.slots ?? 4;
  const holdMax = input.holdDays ?? 15;
  const minDte = input.minDte ?? 14;
  const days = [...new Set(input.series.flatMap((s) => s.days.map((d) => d.day)))].sort();
  const idxOf = new Map(input.series.map((s) => [s.symbol, new Map(s.days.map((d, i) => [d.day, i]))]));
  const seriesOf = new Map(input.series.map((s) => [s.symbol, s]));
  const trades: SpreadTrade[] = [];
  const mtm: MtmPoint[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  let realized = 0, peak = book, maxDd = 0;
  type Leg = { strike: number; type: "CE" | "PE" };
  interface Pos { symbol: string; level: number; entryDay: string; expiry: string; units: number; long: Leg; short: Leg; longAsk: number; shortBid: number; debit: number; vol: number; holdDays: number; buyTurn: number; sellTurn: number }
  let open: Pos[] = [];
  let pending = new Map<string, number>();   // symbol → breakout level, taken at the next open
  const at = (day: string, hm: string) => new Date(`${day}T${hm}:00+05:30`);
  const legMid = (spot: number, leg: Leg, vol: number, expiry: string, when: Date) => {
    const t = Math.max((Date.parse(`${expiry}T15:30:00+05:30`) - when.getTime()) / (365 * 86_400_000), 1 / (365 * 24 * 60));
    return Math.max(0.05, greeks({ spot, strike: leg.strike, tYears: t, rate: RATE, vol, type: leg.type }).price);
  };

  for (const day of days) {
    // Exits on today's close.
    for (const p of [...open]) {
      const i = idxOf.get(p.symbol)!.get(day);
      if (i === undefined) continue;
      const bar = seriesOf.get(p.symbol)!.days[i]!;
      p.holdDays++;
      const longBid = legMid(bar.c, p.long, p.vol, p.expiry, at(day, "15:30")) * (1 - 0.005);
      const shortAsk = legMid(bar.c, p.short, p.vol, p.expiry, at(day, "15:30")) * (1 + 0.005);
      const exitValue = longBid - shortAsk;
      let reason: string | null = null;
      if (exitValue >= 2 * p.debit) reason = "TARGET_2X";
      else if (bar.c < p.level) reason = "BREAK_FAILED";
      else if (p.holdDays >= holdMax || day >= addDays(p.expiry, -1)) reason = "TIME";
      if (!reason) continue;
      const grossRs = round2((longBid - p.longAsk + p.shortBid - shortAsk) * p.units);
      const costsRs = optionSpreadCharges({ buyTurnover: p.buyTurn + shortAsk * p.units, sellTurnover: p.sellTurn + longBid * p.units, orders: 4 });
      const netRs = round2(grossRs - costsRs);
      const riskRs = round2(p.debit * p.units);
      realized += netRs;
      trades.push({
        lane: "L2-RISK-SIZED-SPREAD", symbol: p.symbol, direction: "LONG", entryTs: p.entryDay, exitTs: day, entry: round2(p.debit), exit: round2(exitValue),
        qty: p.units, grossRs, costsRs, netRs, riskRs, grossR: round2(grossRs / riskRs), netR: round2(netRs / riskRs), reason,
        lot: p.units, strikes: [p.long.strike, p.short.strike], expiry: p.expiry, holdDays: p.holdDays,
      });
      open = open.filter((x) => x !== p);
    }

    // Entries at today's open, for breakouts signalled at yesterday's close and still allowed today.
    for (const [symbol, level] of [...pending]) {
      if (open.length >= slots || open.some((p) => p.symbol === symbol)) continue;
      const i = idxOf.get(symbol)!.get(day);
      if (i === undefined) continue;
      const s = seriesOf.get(symbol)!;
      const spot = s.days[i]!.o;
      if (!regimeAllows(input.regime.get(day))) { skip("regime"); continue; }
      const black = input.blackout(symbol, day);
      if (black !== false) { skip(black === true ? "earnings_blackout" : "calendar_unavailable"); continue; }
      const lot = input.lotSize(symbol);
      if (lot == null) { skip("lot_unknown"); continue; }
      const step = stepFor(spot);
      const atm = Math.round(spot / step) * step;
      const otm = Math.round((atm * 1.03) / step) * step;
      let expiry = input.expiryOn(day);
      if (daysBetween(day, expiry) < minDte) expiry = input.expiryOn(addDays(expiry, 1));
      const closes = s.days.slice(Math.max(0, i - 20), i).map((d) => d.c);
      const vol = realisedVol(closes.length >= 2 ? closes : [spot, spot]);
      const longMid = legMid(spot, { strike: atm, type: "CE" }, vol, expiry, at(day, "09:15"));
      const shortMid = legMid(spot, { strike: otm, type: "CE" }, vol, expiry, at(day, "09:15"));
      const longAsk = longMid * 1.005, shortBid = shortMid * 0.995;
      const debit = longAsk - shortBid;
      const sized = riskSizedLots({ netDebit: debit, lotSize: lot });
      if (sized.skip) { skip(sized.skip.startsWith("one lot") ? "one_lot_over_cap" : "debit_or_lot"); continue; }
      const units = sized.lots * lot;
      open.push({
        symbol, level, entryDay: day, expiry, units, long: { strike: atm, type: "CE" }, short: { strike: otm, type: "CE" },
        longAsk, shortBid, debit, vol, holdDays: 0, buyTurn: longAsk * units, sellTurn: shortBid * units,
      });
    }

    // Signals at today's close (long breakouts only), taken at tomorrow's open.
    const next = new Map<string, number>();
    for (const s of input.series) {
      const i = idxOf.get(s.symbol)!.get(day);
      if (i === undefined || i < 20) continue;
      if (open.some((p) => p.symbol === s.symbol)) continue;
      const hi = Math.max(...s.days.slice(i - 20, i).map((d) => d.h));
      if (s.days[i]!.c > hi) next.set(s.symbol, hi);
    }
    pending = next;

    // Mark to market at today's close.
    let unreal = 0;
    for (const p of open) {
      const i = idxOf.get(p.symbol)!.get(day);
      if (i === undefined) continue;
      const spot = seriesOf.get(p.symbol)!.days[i]!.c;
      const value = legMid(spot, p.long, p.vol, p.expiry, at(day, "15:30")) - legMid(spot, p.short, p.vol, p.expiry, at(day, "15:30"));
      unreal += (value - p.debit) * p.units;
    }
    const equity = book + realized + unreal;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    mtm.push({ day, equity: round2(equity) });
  }
  return { trades, mtm, maxDrawdownPct: round2((maxDd / book) * 100), skipped };
}

function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T12:00:00+05:30`) + n * 86_400_000).toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00+05:30`) - Date.parse(`${a}T12:00:00+05:30`)) / 86_400_000);
}
