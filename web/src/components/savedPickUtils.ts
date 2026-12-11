import { indexLotSizeFromName } from "../lib/services/indexLotSizes.ts";

export interface CalculatorPick {
  id: string;
  instrument: string;
  instrumentType: string;
  direction: string;
  entry?: number | null;
  stopLoss?: number | null;
  targets?: number[];
  source?: string;
  note?: string;
  livePrice?: number | null;
}

// Shared index table (services/indexLotSizes.ts). Non-index instruments keep 1.
export function defaultLotSize(instrument: string, instrumentType: string): number {
  if (instrumentType === "STOCK") return 1;
  return indexLotSizeFromName(instrument) ?? 1;
}
