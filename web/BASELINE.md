# Test baseline (forward-attribution anchor)

This is an anchor for attributing test-count changes going forward. It is not a reconciliation target.

- **Baseline commit:** `c12e587a71f406a3dcef7d5a44108d0cf62f9f40`
- **Baseline date:** 2026-12-11T08:01:52Z (run started 07:59:09Z)
- **Baseline tests:** 4634 / 4634 pass / 0 fail (0 environment failures; run in the working repo)

## Tree state at baseline: dirty

Uncommitted when the baseline ran:
- `web/package.json` (test glob now includes `tests/strategy-conformance/**/*.test.ts`)
- `web/src/lib/config/` (`lanes.ts`, `lanes.test.ts`)
- Session A in-flight: `web/src/lib/paperEngine.ts`, `web/src/lib/paperEngineWindows.test.ts`, `web/src/lib/services/executionFilters.ts`, `web/src/lib/services/liveOpportunityCollector.ts`, `web/src/lib/services/upstoxStreamClient.ts`, `web/src/lib/services/upstoxStreamClient.subscriptions.test.ts`

## Rule from this hash forward

Every commit's test-count change is attributed by file. A commit that changes the count without adding a test file is reported before the next commit.
