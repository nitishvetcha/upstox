import { logEvent } from "./lib/ops/structuredLog.ts";
import { hydrateDurableStateAtBoot } from "./lib/services/durableBoot.ts";

export function registerNodeInstrumentation() {
  logEvent("info", "app_startup", {
    node: process.version,
    provider: process.env.MARKET_DATA_PROVIDER ?? "upstox",
  });
  hydrateDurableStateAtBoot()
    .then((r) => logEvent("info", "durable_state_restored", r))
    .catch((e) => logEvent("warn", "durable_state_restore_failed", { message: e instanceof Error ? e.message : String(e) }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      logEvent("info", "app_shutdown", { signal });
    });
  }
}
