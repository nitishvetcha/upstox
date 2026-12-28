# Freeze protocol: exec-v1.2

Applies to the Exec-V1 paper ledger from `EXEC_V1_2_EFFECTIVE_FROM` (2026-12-12 00:00 IST) until the 250-trade readiness gate completes or the ledger is reset.

## Frozen while exec-v1.2 runs

Only these changes are allowed:

1. Bug fixes that restore fail-closed behaviour.
2. Telemetry-only additions that do not alter entry or exit decisions.
3. Alert-format fixes that do not alter trade logic.

Anything else is a **sample reset**: bump `EXEC_V1_2_FILTER_VERSION`, set a new effective date, restart the readiness counter, and record the reason in the changelog below.

## Frozen constants

- `EXEC_V1_EFFECTIVE_FROM`, `exec-v1.1`, and `src/lib/engine/strategy.ts` with every frozen hash: not touched by v1.2.
- Broker order endpoints stay blocked. The read-only allow-list is OAuth, `/v2/charges/brokerage`, `/v2/charges/margin`, `/v2/portfolio/long-term-holdings` (Portfolio Health) and `/v2/market-quote/quotes` (quotes). No `/order/*` endpoint is allowed.
- `EXECUTION_MODE` stays `PAPER`.

## Exit-change gate: explicit override (2026-12-11)

The 2026-12-03 exit-change gate requires 100+ costed closed exec-v1 trades with net profit factor above 1.0 before any exit tweak ships.

**Override, by explicit user sign-off on 2026-12-11.** Reason: the gate cannot be met on the timeline. Exec-v1.2 resets the readiness counter to zero, so the 100-trade population cannot be reached before the v1.2 250-trade gate. Exit layers (premium stops, time stop, giveback change) ship under exec-v1.2 on this override.

## Bisection order if v1.2 fails the 250-trade gate

1. Revert the exit layers first: Layer 1 and Layer 2 premium stops, TIME_STOP, and the Layer 3 giveback change.
2. Keep the entry windows, the WebSocket depth telemetry, the ledger columns, the daily cap, and the alert changes.
3. Reset the readiness counter.
4. Retest from zero.

## Push and deploy rules

- No push to `origin/main` between 09:15 and 15:30 IST. Commits are prepared during the day.
- `6e86b25f` (exec-v1.1 candle VIX gate, live VIX quote, lane badge, MF holdings) pushes first, after 15:35 IST.
- The exec-v1.2 push waits until the WebSocket depth check passes. It does not share a push with `6e86b25f`.
- **Gate for the exec-v1.2 push:** a manual end-to-end check must show a real paper entry with a non-null `entry_quote_age_ms` taken from the depth feed's `currentTs`. There is no REST fallback. If the WebSocket wiring is not ready by the push window, the v1.2 push is skipped and exec-v1.1 keeps running.

## Commit order for exec-v1.2

1. Version switch and this freeze document.
2. WebSocket depth wiring and telemetry. This commit blocks further pushes until verified.
3. Entry windows and expiry overrides.
4. Ledger columns, daily cap, readiness gate.
5. Alert templates, `trade_id` guard, `ALERT_FAILED`, EOD summary.
6. Premium stops (Layers 1–2).
7. TIME_STOP and the Layer 3 giveback change.

## Naming

- The spec's `BE_FLOOR` is implemented as `BREAKEVEN_STOP`. The enum keeps `BREAKEVEN_STOP`.
- The 5m Candle lane keeps its 13:30 entry cutoff. A 13:00 cutoff is a separate follow-up experiment, after `6e86b25f` has run a few sessions.

## Changelog

- 2026-12-11: Freeze protocol written. Exit-change gate overridden by explicit user sign-off. `EXEC_V1_2_EFFECTIVE_FROM` set to 2026-12-12 00:00 IST.

## Stream topology (v1.2)

- v1.2 runs two Upstox WebSocket connections: Next and the bot. This uses the full 2-per-user budget. Any new component that needs a stream must share one of these or consolidate. Post-v1.2, evaluate whether Next's stream is needed: if every Next page reads from the DB, the stream can move to the bot alone, freeing the second socket.
- Day-rollover socket close: reconnection is untested live. First failure triggers rollback to exec-v1.1 for the day. Debug offline; do not chase during market hours.

## Decisions recorded for v1.2 (2026-12-11)

- **Exit fill model (Q1):** v1.2 exit fills use `calculateExitFill`. Depth book when present; otherwise bid × (1 − 1%) (100 bps, static). `exit_slippage_bps` is recorded from that fill. The chase simulator is not used for P&L. Full depth-walk fills are v1.3 scope.
- **Limitation, p75 breakeven floor:** with no real depth exits yet, the p75 falls back to the static 100 bps. This is a fill-realism limit, not a logic bug. The floor switches to p75 once at least 20 exec-v1.2 exits carry the field; the log line `BE_FLOOR_MODE` shows which mode is active.
- **Opening-range trigger (Q2):** the Layer 1 trigger is the 5m opening-range high (CE) or low (PE) from `snapshot.technical`, stored at entry. If the range is null, the trigger falls back to spot and logs `LAYER1_TRIGGER_FALLBACK` for that trade. No silent fallback.
- **Alert caller (Q3):** alerts are sent by the caller after the cycle or open attempt, not inside `processRecommendation`. The outcome is written onto the trade through the same save (`entryAlertStatus` / `exitAlertStatus`). A lane with a failed alert send refuses new entries (`ALERT_CHANNEL_DOWN`) until the channel recovers. Manual entry routes are covered by the next cycle's dispatch, not at the moment of entry.

## Known issues, v1.2 (not fixed for v1.2 go-live)

- **Alert fields show n/a (fix in v1.2.1).** The alerts show n/a for the underlying level, the breakeven floor, the giveback threshold, and entry/exit slippage. `exitSlippageBps` is now populated; the others fill in v1.2.1. A comment in `src/lib/services/execTradeAlerts.ts` that says these "land with the Layer 3 commit" is stale and gets fixed with the next change.
- **Manual entry routes bypass the open-flow pause gate (fix in v1.2.1).** `/api/paper-trading/enter` and `/api/recommendations/[id]/paper-trade` skip the `ALERT_CHANNEL_DOWN` pause check. Their alerts go out on the next cycle. Acceptable for v1.2 because these routes are operator-initiated, not automatic.
  - **Closed 2026-12-11:** both routes now refuse with the same `ALERT_CHANNEL_DOWN` reason while the exec-v1.2 lane is paused (`execEntryBlockedByAlerts` in `execTradeAlerts.ts`).
- **Layer 1 (UNDERLYING_INVALID) not wired in v1.2.** Reason: VWAP is null for indices in `snapshot.technical`, so Layer 1 needs lab momentum for VWAP in addition to ATR (which is available). Wiring deferred to v1.2.1, which is additive and does not reset the readiness counter. Layer 2 (PREMIUM_STOP) covers the disaster case in the interim.
- **TIME_STOP depends on ATR from the lab collector's 5m momentum (watch on Monday).** The momentum is fresh up to 15 minutes after the last completed bar. When no usable ATR is available, TIME_STOP cannot be measured, so the trade takes the 45-minute exit (`TIME_EXIT_45M`) unconditionally, and the log line `EXIT_REASON TIME_STOP_ATR_NULL` is written. A fresh ATR keeps TIME_STOP conditional. Monday's E2E should confirm that TIME_STOP fires on a fresh ATR and that `TIME_STOP_ATR_NULL` appears only when the feed actually went stale. MOMENTUM_FADE_EXIT is lab-only and does not apply to exec-v1.2.

## Real-money verdict (2026-12-11)

Owner request after Monday's E2E. The freeze on `CandidateViews.tsx` is lifted for this change.

- **Verdict helper:** `src/lib/recommendations/actionVerdict.ts`. Pure. Shared by `/scan` cards and rows, the `/opportunities` option cards, and the Telegram entry lines.
- **States:** BUY (1 LOT), WAIT (ABOVE MAX ENTRY), WAIT (SPREAD / QUOTE), SKIP (LOW CONVICTION), BLOCKED (Rejected fill or daily lockout), and PAPER / RESEARCH ONLY.
- **Real-money lanes:** Exec-V1 (exec-v1.1 and exec-v1.2, single leg) and Option Runner on NIFTY, BANKNIFTY and FINNIFTY. Everything else is paper only.
- **Fail closed:** an unknown breaker blocks, and a missing live LTP or Max Entry waits.
- **Known gap:** `/scan` carries no live LTP, so its Prime A+/A cards show WAIT (NO LIVE PRICE) until a live quote is wired in.
- **Known gap:** the Exec-V1 signal card still says `PAPER VALIDATION — DO NOT TRADE LIVE` in its header, under the new verdict line.
- **Not changed:** `ACTIVE_FILTER_VERSION` stays `exec-v1.1`. Switching it to exec-v1.2 is a separate decision.
- **Not pushed:** the exec-v1.2 commits and this change stay local until the owner confirms the E2E result.

## Exec-V1 paper sizing (2026-12-24)

Owner decision. One lot of an index option risks more than the per-trade limit, so Exec-V1 could not open any paper trade.

- **Changed, paper only:** when no whole lot fits the limit, Exec-V1 opens exactly one lot of an index option in the paper ledger. Larger capital keeps its normal sizing. Commodities get no allowance.
- **Not changed:** the strategy rules, the real-money per-trade limit and its warning, the daily loss limits, and the position-count limit.
- **Alert:** the Exec-V1 entry message now carries the same one-lot loss line as the BUY box.
- **Effect to know:** paper losses count towards the shared daily lockout, so an Exec-V1 paper loss can block a BUY later that day.

## Exec-V1 paper only, breakers and cloud uploads (2026-12-28)

Owner decision after the first Exec-V1 paper trades (both lost, -Rs 3,532) and a journal of 24 wins and 99 losses.

- **Exec-V1 is paper only.** The verdict never reads BUY for Exec-V1 and Telegram sends no Exec-V1 entry alert, unless the server sets `EXEC_V1_REAL_MONEY=on`. Paper trades continue. Option Runner is unchanged.
- **Circuit breakers read the ledger.** The banner's daily loss and the 2-loss, 60-minute pause were never fed closed trades. Each breaker now counts today's (IST) closed trades of its own profile.
- **Cloud uploads.** The full paper state was uploaded every minute when prices changed (about 40 GB a month on Render). A trade change is still uploaded at once; other changes wait up to 15 minutes.
