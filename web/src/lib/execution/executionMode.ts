// The execution mode is fail closed. Only PAPER (the default) is accepted. No broker adapter is built, so any other value is
// refused and nothing can place a real order from this code.
export type ExecutionMode = "PAPER";

export function resolveExecutionMode(raw: string | undefined): { ok: true; mode: ExecutionMode } | { ok: false; reason: string } {
  const value = (raw ?? "PAPER").trim().toUpperCase();
  if (value === "PAPER") return { ok: true, mode: "PAPER" };
  return { ok: false, reason: `EXECUTION_MODE=${raw} is not supported: no broker adapter exists, so every order stays simulated` };
}
