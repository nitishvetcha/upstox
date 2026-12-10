// Quarterly fundamentals from NSE filings, turned into the record longTermQuarterly serves. Pure: the NSE fetch and the
// extraction of these figures from raw payloads live in scripts/data/fetch-nse-fundamentals.ts. A missing input leaves
// only its own ratio null; the four-quarter EPS run is validated by parseQuarterly.
import { parseQuarterly, type QuarterlyFundamentals } from "../services/longTermQuarterly.ts";

const CRORE = 1e7; // ₹ per crore

export interface NseFundamentalsInput {
  isin: string;
  quarters: { period: string; eps: number }[]; // newest first, four consecutive quarter ends
  netWorthCr: number | null; // net worth at the newest quarter end, ₹ crore
  totalDebtCr: number | null; // borrowings at the newest quarter end, ₹ crore
  patTtmCr: number | null; // profit after tax, trailing four quarters, ₹ crore
  sharesOutstanding: number | null; // number of equity shares
  promoterShares: number | null;
  promoterPledgedShares: number | null; // promoter shares pledged or encumbered
  source: string;
}

// Book value per share, debt to equity, ROE on net worth, and promoter pledge as a share of promoter holding.
// Each ratio is null when its inputs are missing or its denominator is not positive.
export function buildQuarterly(i: NseFundamentalsInput): QuarterlyFundamentals | null {
  const nw = i.netWorthCr !== null && i.netWorthCr > 0 ? i.netWorthCr : null;
  const bvps = nw !== null && i.sharesOutstanding !== null && i.sharesOutstanding > 0 ? (nw * CRORE) / i.sharesOutstanding : null;
  const de = nw !== null && i.totalDebtCr !== null && i.totalDebtCr >= 0 ? i.totalDebtCr / nw : null;
  const roe = nw !== null && i.patTtmCr !== null ? (i.patTtmCr / nw) * 100 : null;
  const pledge =
    i.promoterShares !== null && i.promoterShares > 0 && i.promoterPledgedShares !== null && i.promoterPledgedShares >= 0
      ? (i.promoterPledgedShares / i.promoterShares) * 100
      : null;
  // Trailing EPS is the sum of four consecutive quarters, newest first, each three months before the one before it.
  const q = i.quarters;
  const months = (p: string) => Number(p.slice(0, 4)) * 12 + Number(p.slice(5, 7));
  const consecutive = q.length === 4 && q.every((x, k) => k === 0 || months(q[k - 1]!.period) - months(x.period) === 3);
  if (!consecutive || !q.every((x) => Number.isFinite(x.eps))) return null;
  const ttmEps = q.reduce((a, x) => a + x.eps, 0);
  return parseQuarterly(
    { isin: i.isin, ttmEps, asOf: q[0]!.period, bookValuePerShare: bvps, roePct: roe, debtToEquity: de, promoterPledgePct: pledge, source: i.source },
    i.isin,
  );
}
