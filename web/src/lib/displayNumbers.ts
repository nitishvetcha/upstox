// Display text for a number that may be missing, NaN or infinite. Such a value shows as "—", never as "NaN" or "Infinity".
export function numText(n: number | null | undefined, digits = 2): string {
  return typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "—";
}

// As numText, with a leading "+" for zero and above, the convention for gains and changes.
export function signedText(n: number | null | undefined, digits = 2): string {
  return typeof n === "number" && Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${n.toFixed(digits)}` : "—";
}
