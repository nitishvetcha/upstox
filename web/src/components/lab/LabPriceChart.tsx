"use client";

import { useEffect, useRef, useState } from "react";
import {
  createChart, createSeriesMarkers, CandlestickSeries, HistogramSeries, LineSeries, LineStyle,
  type IChartApi, type UTCTimestamp,
} from "lightweight-charts";
import type { Candle } from "@/lib/types";
import {
  istDayLabel, istLabel, INTRADAY_MOMENTUM, momentumLegend, momentumSeries, type ChartLevel, type ChartMarker, type MomentumConfig,
} from "@/lib/lab/chartSeries";

const C = { fast: "#22d3ee", slow: "#fbbf24", vwap: "#facc15", up: "#34d399", down: "#f87171", grid: "#27272a" };

// Candles with fast/slow EMAs, optional session VWAP, volume and a synchronized RSI(14) pane. Time labels are IST:
// "HH:mm IST" for intraday bars, a day ("03 Dec") for daily bars.
export function LabPriceChart({ bars, levels, markers, height = 360, config = INTRADAY_MOMENTUM, timeLabel = "time" }: {
  bars: Candle[]; levels: ChartLevel[]; markers: ChartMarker[]; height?: number; config?: MomentumConfig; timeLabel?: "time" | "day";
}) {
  const el = useRef<HTMLDivElement | null>(null);
  const [legend, setLegend] = useState("");

  useEffect(() => {
    if (!el.current || bars.length === 0) return;
    const fmt = timeLabel === "day" ? istDayLabel : istLabel;
    const s = momentumSeries(bars, config);
    const chart: IChartApi = createChart(el.current, {
      autoSize: true,
      height,
      layout: { background: { color: "transparent" }, textColor: "#a1a1aa" },
      grid: { vertLines: { color: C.grid }, horzLines: { color: C.grid } },
      localization: { timeFormatter: (t: number) => fmt(t) },
      timeScale: { timeVisible: timeLabel === "time", secondsVisible: false, borderColor: C.grid, tickMarkFormatter: (t: number) => fmt(t) },
      rightPriceScale: { borderColor: C.grid },
    });

    // Pane 0: candles, EMAs, VWAP, volume histogram on its own low scale.
    const candles = chart.addSeries(CandlestickSeries, { upColor: C.up, downColor: C.down, borderVisible: false, wickUpColor: C.up, wickDownColor: C.down });
    candles.setData(s.ohlc.map((b) => ({ ...b, time: b.time as UTCTimestamp })));
    for (const [data, color, title] of [[s.emaFast, C.fast, s.fastLabel], [s.emaSlow, C.slow, s.slowLabel], [s.vwap, C.vwap, "VWAP"]] as const) {
      if (data.length === 0) continue;
      const line = chart.addSeries(LineSeries, { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, title });
      line.setData(data.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    }
    for (const l of levels) {
      candles.createPriceLine({ price: l.price, color: l.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: l.axis, title: l.title });
    }
    createSeriesMarkers(candles, markers.map((m) => ({
      time: m.time as UTCTimestamp,
      position: m.kind === "ENTRY" ? (m.side === "LONG" ? "belowBar" : "aboveBar") : "inBar",
      color: m.kind === "ENTRY" ? "#60a5fa" : "#a1a1aa",
      shape: m.kind === "ENTRY" ? (m.side === "LONG" ? "arrowUp" : "arrowDown") : "circle",
      text: m.text,
    })));
    const vol = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "volume" } });
    vol.setData(s.volume.map((v) => ({ time: v.time as UTCTimestamp, value: v.value, color: v.color })));
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    candles.priceScale().applyOptions({ scaleMargins: { top: 0.05, bottom: 0.2 } });

    // Pane 1: RSI(14) with 70 / 30 bands.
    chart.addPane();
    const rsi = chart.addSeries(LineSeries, { color: "#c084fc", lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: "RSI 14" }, 1);
    rsi.setData(s.rsi.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    rsi.createPriceLine({ price: 70, color: "#f87171", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
    rsi.createPriceLine({ price: 30, color: "#34d399", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
    rsi.priceScale().applyOptions({ scaleMargins: { top: 0.1, bottom: 0.1 } });

    // Legend: live values for the bar under the crosshair, or the newest bar when the pointer is off the chart.
    const last = s.ohlc.length - 1;
    setLegend(momentumLegend(s, last));
    chart.subscribeCrosshairMove((p) => {
      const i = p.time === undefined ? -1 : s.ohlc.findIndex((b) => b.time === p.time);
      setLegend(momentumLegend(s, i < 0 ? last : i));
    });
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [bars, levels, markers, height, config, timeLabel]);

  if (bars.length === 0) return <p className="text-xs text-zinc-500">No bars to chart yet.</p>;
  return (
    <div>
      <p className="mb-1 font-mono text-[11px] text-zinc-400">{legend}</p>
      <div ref={el} style={{ height }} />
    </div>
  );
}
