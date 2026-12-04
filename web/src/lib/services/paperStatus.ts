// Opportunity statuses that end a record's life. Lives apart from paperOpportunityStore so the readiness population
// module can use it without an import cycle. paperOpportunityStore re-exports it.
import type { PaperStatus } from "./paperOpportunityStore.ts";

export const TERMINAL_STATES: PaperStatus[] = [
  "TARGET1_HIT",
  "TARGET2_HIT",
  "STOP_HIT",
  "EXPIRED",
  "INVALIDATED",
  "EOD_EXIT",
  "TIME_EXIT_45M",
  "TIME_EXIT_25M",
  "TIME_EXIT_8M",
  "MANUAL_CLOSE",
  "EOD_UNPRICED",
];
