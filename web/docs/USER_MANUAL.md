# User Manual

Written for: the operator of this app, who runs it each trading day, reads the Telegram alerts, and decides what to do with them.

This manual describes what the code does as of commit `89c5dbcc`. Where the code differs from what the design notes say, the difference is listed in section 7, "Known gaps". Read that section before you rely on a field in an alert.

---

## 1. System overview and daily schedule

### What the app is

This is a paper-trading decision engine for the Indian market (NSE index options and a few other instruments).

- **Paper only.** `EXECUTION_MODE=PAPER`. Every order is simulated against a local ledger. Nothing is sent to a broker. The Upstox order endpoints (`/v2/order/*`, `/v3/order/*`) are blocked by invariant tests. The only Upstox endpoints the app may call are OAuth, `/v2/charges/brokerage` and `/v2/charges/margin`. (`SAFETY-02` and `SAFETY-03`.)
- **Fake money, real prices.** Entries are filled against the live order book, with a 5-level depth walk where depth is available. Charges are modelled after the 2026 Indian charge schedule.
- **Live market data.** Quotes come from the Upstox V3 WebSocket. A bot process (`bot:runner`) also runs its own stream and sends Telegram messages.

### Two live rule sets

| | `exec-v1.1` | `exec-v1.2` |
|---|---|---|
| Status | The filter version the scanner uses today (`ACTIVE_FILTER_VERSION` in `src/lib/services/executionFilters.ts`). | Built and tested in code. Not the default. Switch on with `EXEC_FILTER_VERSION` (see below), or with the push held for Monday's end-to-end (E2E) check. |
| Entry | Spread and freshness gates on the candidate. | Adds a depth gate that refuses books older than 30 s, and an opening-range trigger with a fallback. |
| Exits | Stop, target, and a 45-minute theta exit. | Adds a hard premium stop (Layer 2), a breakeven floor, a profit lock, and a TIME_STOP. Layer 1 (underlying structure stop) is not wired. |
| Square-off | 15:15 IST. | 15:10 IST. Expiry-day force-exit at 14:30 IST. |
| Alerts | Exec-V1 signal and exit alerts. | Entry and exit alerts through `execTradeAlerts.ts`. |

Trades from the two rule sets are kept apart. Each trade carries its filter version.

**Switching the active rule set (`EXEC_FILTER_VERSION`).** The default stays `exec-v1.1`. Set the environment variable `EXEC_FILTER_VERSION=exec-v1.2` on the server (Render: Environment tab) to make `exec-v1.2` the active version. Only the exact value `exec-v1.2` switches it; surrounding spaces are ignored. Any other value, including an empty value, `exec-v1.1`, `EXEC-V1.2`, or `v1.2`, keeps `exec-v1.1`. Restart the service after changing it. The env var does not change the code-level effective dates (`EXEC_V1_2_EFFECTIVE_FROM`).

### Daily IST timeline

All times are IST. Times marked "code" come from the source. Times marked "rule" are operating rules, not code.

| Time (IST) | What happens | Source |
|---|---|---|
| 08:30 | Upstox login warning, **only if** the token is missing or expired. Silent when the token is good. One per trading day. | `dailyHeartbeat.ts` (code) |
| 09:10 | Pre-market Telegram check: Upstox token status and cloud persistence. Sent every trading morning, whatever the state. | `dailyHeartbeat.ts` (code) |
| 09:15 | Market opens. Scanning starts. The 5m Candle Lab lane begins its opening-range read. | `time.ts` (code) |
| 11:00–12:30 | Midday chop block for the 5m Candle lane. Signals in this window are rejected as `midday_chop`. 12:30 itself is allowed. | `candleRegime.ts` (code) |
| 13:30 | Entry cutoff for the 5m Candle lane. Index-expiry entries are blocked from this time on expiry days. | `candle5m.ts`, `executionFilters.ts` (code) |
| 13:30–15:10 | Option Runner Lab entry window (`entryFromMinute` 13:30, `entryToMinute` 15:10). | `profiles.ts` (code) |
| 14:00 | Profit-lock giveback tightens from 45% to 35% of peak. | `postEntryManager` / `execPostEntry.ts` (code) |
| 14:30 | Expiry-day force-exit: every open exec-v1.2 position on an expiry day exits. | `executionFilters.ts` (code) |
| 15:10 | exec-v1.2 square-off. | `executionFilters.ts` (code) |
| 15:15 | Square-off for exec-v1.1 and for the lab index-option lanes. | `bars.ts`, `runner.ts` (code) |
| 15:30 | NSE regular session closes. | `time.ts` (code) |
| 15:32–16:00 | Strategy Lab EOD summary, sent once per trading day. | `labAlerts.ts` (code) |
| 15:45–15:49 | Daily heartbeat end-of-day summary. | `dailyHeartbeat.ts` (code) |
| After 15:35 | Safe deployment window. | Operating rule. No pushes to `origin` between 09:15 and 15:30 IST. |

---

## 2. Telegram alerts guide

Every alert below is sent by the app to your configured Telegram chat. The header is the first line, exactly as the code writes it.

Two rules hold across all of them:

- **Paper unless marked guarded.** Paper alerts describe simulated trades. A green or blue Exec-V1 or Option Runner alert carries the `[GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]` label. For that alert, and only that one lot, you may place the order yourself on Upstox under section 3.1. The app places no orders.
- **A failed send is visible.** Exec-v1.2 entry and exit alerts record `ALERT_FAILED` on the trade. Section 2.9 explains what that does.

### 2.0 The verdict line and what reaches Telegram

Every entry alert starts with one verdict line. The same text heads each `/scan` card and `/opportunities` option card.

| Verdict line | Meaning |
|---|---|
| `🟢 ACTIONABLE · BUY (1 LOT)` | Grade A+ or A, fill Prime, live LTP at or below Max entry, daily breaker normal. |
| `🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)` | Live LTP is above Max entry. Do not chase. |
| `🔵 NOT ACTIONABLE · WAIT (SPREAD / QUOTE)` | Grade A+ or A with a Standard fill. Wait for Prime. |
| `🔵 NOT ACTIONABLE · WAIT (NO LIVE PRICE)` | Prime, but no live LTP or no Max entry. Wait. |
| `🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)` | Grade B or C. |
| `🔴 DO NOT BUY · BLOCKED` | Rejected fill, daily loss lockout, or breaker status unknown. |
| `⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY` | Paper-only lane. |

**Real-money lanes:** Exec-V1 (single leg) and Option Runner on NIFTY, BANKNIFTY and FINNIFTY. Every other lane is paper: MCX, multi-leg spreads, the 5m Candle Lab, and Research / Shadow.

**Telegram filter on real-money lanes.** An entry reaches Telegram only when its verdict is green or blue, which means grade A+ or A with a usable fill. Grade B, grade C, and Rejected fills are not sent and leave no record. Yellow and red states are never sent. An exit alert for an exec-v1.2 or runner trade goes out only if its entry alert was sent.

**What the filter does not cover.** Paper lanes keep alerting, under the paper line. Discord signal alerts are not filtered by this rule, so they still receive grade B and C signals.

### 2.0a Rationale line on cards and entry alerts

Every scan card, opportunities card and Telegram entry alert (🟢 or 🔵) carries one deterministic line, built from the stored fields only (no model call):

`Rationale: A+ setup · trend n/a · RVOL n/a · DTE 3 · spread 0.84% · quote 1.2s (Prime fill) · post-tax R:R 1.94`

- **What each part is:** conviction grade, trend and RVOL (`n/a` when not recorded), trading days to expiry, bid-ask spread, quote age and fill grade, and the post-tax reward-to-risk ratio.
- **What to do:** read it as a summary, not a signal. The verdict line and the 4-colour matrix still decide.

### 2.1 Exec-V1 signal alert (exec-v1.1)

- **Header:** the verdict line (section 2.0), then `🟢 [GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]` on a green or blue A+/A real-money signal, or `🧪 [PAPER VALIDATION — DO NOT TRADE LIVE]` otherwise. Then `🟢` (CE) or `🔴` (PE), then `⭐ GRADE A+` or `GRADE A`/`GRADE B`, then `SIGNAL · <underlying>`.
- **When it fires:** when the live opportunity collector or the commodity scan produces a signal that passes the Exec-V1 gates. Called from `liveOpportunityCollector.ts` and `marketScheduleRunner.ts` through `notifyOpportunitySignal`.
- **Sample:**

  ```
  🟢 ACTIONABLE · BUY (1 LOT)
  🟢 [GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]
  🟢 ⭐ GRADE A+ SIGNAL · NIFTY
  Lane: Exec-V1 (<strategy>)
  Contract: NIFTY 24500 CE
  Quote: Live: 3s ago | Spread: <tier>
  Score: 82/100 | Confidence: 74%
  • Entry: ₹120.0 (LIMIT ONLY)
  • Max entry (do not chase): ₹123.5
  • Stop Loss: ₹104.0
  • Target 1: ₹140.0 (R:R 1.50x)
  • Net ₹ at Target 1: +₹1,250 (after 2026 charges)
  • Net ₹ at Stop: −₹1,340 (after 2026 charges)
  • 45m Theta Stop: Exit by 10:45 if T1 not reached.
  ```

- **What it means and what to do:** on a guarded card, the one-lot rules in section 3.1 apply. On a paper card, the signal is for validation only: read the grade and fill (section 3) and do not trade it live. If `Max entry` shows `—`, the lot size is unknown and the money figures are missing. Do not place the order.
- **Known gap:** the card still shows a "45m Theta Stop" line. That is the exec-v1.1 rule. The exec-v1.2 stops are in section 4.

### 2.2 Exec-V1 exit alert (exec-v1.1)

- **Headers:**
  - `🏆 PROFIT TARGET HIT: <underlying> <strike> <CE/PE>` when realised R is positive.
  - `🛑 POSITION CLOSED: <underlying> <strike> <CE/PE>` otherwise.
- **When it fires:** when the paper monitor closes an Exec-V1 position (`paperOpportunityMonitor.ts` calls `notifyTradeExit`). Sent once per trade and exit reason.
- **Fields:** `Outcome:` (the exit reason), realised P&L, and realised R.
- **What to do:** read the outcome. No action is needed for a paper close.

### 2.3 exec-v1.2 entry alert

- **Header:** the verdict line (section 2.0), then `⚡ STRATEGY LAB ENTRY`. The `Lane` line reads `Guarded 1-lot calibration · manual Upstox only` on a green or blue entry, which is the only kind sent. An entry with no verdict reads `Paper`.
- **When it fires:** the first cycle after an exec-v1.2 trade opens, if the entry is within 30 minutes and passes the Telegram filter in section 2.0. Source: `execTradeAlerts.ts` (dispatch) and `labAlertMessages.ts` (text). Each sent entry gets one alert.
- **Sample** (fields in `n/a` are current behaviour, not an error):

  ```
  🟢 ACTIONABLE · BUY (1 LOT)
  ⚡ STRATEGY LAB ENTRY
  Lane: exec-v1.2 | Guarded 1-lot calibration · manual Upstox only
  Instrument: NIFTY 24500 CE (2026-12-15)
  Grade: A+ | Fill: PRIME
  Spread: 0.80% | Quote age: 2.1s
  Max entry: ₹123.50 | Live LTP: ₹120.00
  Side: BUY | Qty: 65 (1 lot)
  Entry: ₹120.00 | Simulated fill (ask-side depth)
  1-lot capital: ₹7,800.00 | Net T1: +₹1,250
  Stop: ₹98.40 (18.0% premium | underlying invalidation @ n/a)
  T1: ₹140.00 (+1.50R) | T2: ₹160.00 (+2.50R)
  Net BE floor activates at: n/a (+0.6R net)
  Charges deducted: STT 0.15% sell + brokerage + GST + stamp
  Reason: <setup reason> | RVOL n/a×
  Trade ID: <id>
  ```

- **Fields to note:**
  - `underlying invalidation @ n/a`: Layer 1 is not wired (section 7).
  - `Net BE floor activates at: n/a`: the floor price is not computed on the entry alert yet.
  - `RVOL n/a×`: RVOL is not passed to exec-v1.2 entries.
  - `Spread at entry` and `Quote age` are real values from the entry quote.
- **What it means and what to do:** a simulated entry was taken. Check the stop and target. If the quote age is high, the trade passed the 30 s gate but is close to the limit. No live action.

### 2.4 exec-v1.2 exit alert

- **Header:** `🛑 STRATEGY LAB EXIT`. Always the stop-sign header for exec-v1.2, even on a winning trade.
- **When it fires:** the first cycle after an exec-v1.2 trade closes. One alert per trade.
- **Sample:**

  ```
  🛑 STRATEGY LAB EXIT
  Trade ID: <id>
  Reason: TIME_EXIT_45M
  Exit: ₹104.50 | Peak R reached: +0.62R
  Realized: −0.31R net after all charges
  Peak giveback: 150.0% (threshold n/a% pre-14:00)
  Duration: 46 min
  Slippage: entry n/a bps / exit 38 bps
  Ledger: n/a open → n/a open | Daily net R: −0.31R
  ```

- **Fields to note:**
  - `Reason:` is the ledger exit reason. The exact labels are in section 4.
  - `threshold n/a%`: the profit-lock threshold is not carried on the alert yet.
  - `entry n/a bps`: the entry slippage is not carried on the alert yet.
  - `Ledger: n/a open → n/a open`: ledger open counts are not wired.
  - `Peak giveback` above 100% can happen when the trade closes below entry after a win. Read it as "gave back more than the peak".
- **What to do:** read `Reason`. `TIME_EXIT_45M` on a trade that opened today means either a feed gap (ATR not available) or a normal 45-minute timeout. Check the exec-v1.2 time-stop notes in section 4.

### 2.5 Strategy Lab entry alert (Option Runner and 5M Candle)

- **Header:** the verdict line, then `⚡ STRATEGY LAB · OPTION RUNNER` or `⚡ STRATEGY LAB · 5M CANDLE`. On an Option Runner entry, the third line is `🟢 [GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]`, and only green or blue runner entries are sent. On a 5M Candle entry, the verdict is `⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY` and the third line is `🧪 Paper trade · research lane, not Exec-V1 · do not trade live`.
- **When it fires:** when a lab trade opens on `lab-options-runner` (NIFTY, BANKNIFTY, FINNIFTY) or `lab-candle-5m`. Stock trades are never alerted. Only trades opened in the last 30 minutes are announced, so a redeploy does not replay old trades. Each trade is announced once.
- **Fields:** `Lane`, `Grade` (`UNGRADED` when the opportunity has no grade), `Underlying`, `Contract` with quantity, `Entry LTP` and `Fill`, `Max entry`, `Stop`, `Target` (for the runner this is a reference only, because the runner exits on its trailing stop), `Mid spread`, `RVOL`, `DTE` (trading days to expiry), and net ₹ at target and at stop after 2026 charges.
- **What it means and what to do:** a guarded runner entry is a one-lot calibration: place it only under section 3.1. A 5M Candle entry is a research-lane paper entry: use it to judge the lab, not to trade. A `DTE` above 5 trading days needs RVOL of at least 1.8× (`runnerExpiryGate` in `runner.ts`). If `RVOL` shows `n/a`, volume was unavailable and the runner should have blocked the entry.

### 2.6 Strategy Lab exit alert (Option Runner and 5M Candle)

- **Header:** `✅ STRATEGY LAB EXIT · <lane>` when the net is positive, `🛑 STRATEGY LAB EXIT · <lane>` otherwise.
- **Exit kinds:**
  - `TARGET`: target hit.
  - `TRAIL_STOP`: trailing stop or breakeven stop.
  - `STOP`: stop loss or overnight gap exit.
  - `EOD_EXIT`: end-of-day, expiry, settlement, or a time exit (25 m, 45 m, 8 m, expiry or 3-day time exits).
  - `PROFIT_LOCK_EXIT` and `MOMENTUM_FADE_EXIT`: the lab post-entry rules (section 4).
- **Peak line:** `Peak reached: +x.xxR → locked at exit: +y.yyR` appears only for `PROFIT_LOCK_EXIT` and `MOMENTUM_FADE_EXIT`.
- **Not announced:** manual closes and cancellations.
- **What to do:** read the kind and the net R. A `PROFIT_LOCK_EXIT` is the intended behaviour. A `STOP` on the runner is expected when the trailing stop is hit.

### 2.7 Strategy Lab EOD summary

- **Header:** `📊 STRATEGY LAB EOD SUMMARY · <date>`, then `🧪 Paper research lanes · not Exec-V1`.
- **When it fires:** once per trading day, between 15:32 and 16:00 IST. It is sent even on a zero-trade day, so an empty digest means "no trades", not "digest broken".
- **Sections:**
  - **Readiness:** per index, whether the runner and candle lanes have bars (`N bars ✓`) or a blocker (`✗ <reason>`). Also the ATR14 value for the index.
  - **Closed today:** each lab trade closed today, with its exit kind, net R and net ₹. Then the net for the day.
  - **Open:** each lab trade still open, with its unrealised P&L.
  - **Gate rejections:** counts for `rvol_gate`, `prior_break`, `trend` and `spread`.
  - **Regime line:** the 5M Candle regime counts for `vix_gate`, `midday_chop`, `expiry_day_block` and `vix_unavailable_pass`, when available.
- **What to do:** read the rejection counts. A high `spread` count means the market was wide. A high `vix_gate` count means the VIX was above the candle lane's ceiling.

### 2.8 Daily heartbeat (09:10 and 15:45)

- **09:10 pre-market check:** header `🌅 Pre-market check · 09:10 IST`, then `✅ Upstox token: VALID` or `⚠️ Upstox token: NOT VALID`, plus a persistence line.
  - If the token is not valid, the message adds: `The paper cycle cannot collect live data until you reconnect.` and a reconnect link.
  - **What to do:** if it says NOT VALID, reconnect Upstox before the market opens.
- **15:45–15:49 end-of-day heartbeat:** the daily end-of-day summary. The exact contents were not re-read for this manual.

### 2.8z 08:30 Upstox login warning (only when the token is bad)

Sent once per IST trading day, inside 08:30–08:39, and **only** when the Upstox token is missing or expired. A good token sends nothing.

- Header `⚠️ Upstox login needed · 08:30 IST`, the token status, and a reconnect link.
- **Why 08:30:** the 08:50 pre-market digest reads the India VIX. Without a token it cannot, and the scan starts blind.
- **What to do:** log in before 08:50.
- A token that is good at 08:30 but expires at 08:35 still gets its one warning: a valid check does not consume the day.
- A failed send does not consume the day either, so the next tick retries.

### 2.8a 08:50 pre-market digest (once per trading day)

Sent once per IST trading day, inside the window 08:50–09:05. It uses the same Telegram channel. It is sent only on a trading day and is never repeated the same day.

- **1) India VIX:** the regime from the live VIX. VIX at or below 18 is `ACTIVE`. Above 18 is `GATED`: the 5m Candle Lab does not trade. If no VIX quote is available, the digest reads `UNKNOWN` and says so.
- **2) Guarded 1-lot lanes:** Exec-V1 and Option Runner on NIFTY 65, BANKNIFTY 30 and FINNIFTY 60, with the daily headroom (₹5,000 maximum loss). Orders are placed by you, manually, in Upstox.
- **3) Long-term caution today:** held stocks with a corporate event within three trading sessions either side. It reads `none` when no held stock is in that window.

**Limit:** section 3 uses the event dates the app already stores. Results dates may be missing, so a caution can be absent even when results are due. Check the company's calendar before acting on `none`.

### 2.8c 15:40 post-market stock digest (once per trading day)

Sent once per IST trading day, inside the window 15:40–15:55. Research only: it never places an order and never tells you to.

- **1) New 🟢 BUY / ACCUMULATE names.** Up to five stocks from the NSE universe screen that score QVM 75 or above **and** fired a trigger chip (Daily Breakout, Momentum Leaders or Volume Shocker). Each line carries `Horizon: 30 Calendar Days (20 Sessions)`, the entry zone and `Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit`. There is no price stop and no price target: see "Why there is no stop price" below.
- **2) Positional Swing (30 Days).** Its own section, headed `⚪ POSITIONAL SWING · OOS FAILED — RESEARCH ONLY (₹0)` while the lane is unpromoted, or `🟢 POSITIONAL SWING · BUY (30 DAYS)` once promoted. It names the lane `Positional-Momentum-V1 (30 Days)`, states the NIFTY 50 regime, and lists each pick with its QVM score, `Horizon: 30 Calendar Days (20 Sessions)`, entry zone, the exit rule and the one-line rationale. When NIFTY 50 is below its 200-DMA **or** its 50-DMA, or the regime cannot be read, the lane opens nothing.
- **3) Held stocks needing a look.** Any Demat holding that has dropped to 🔴 TRIM / EXIT, or that has entered an earnings caution window (a corporate event within three trading sessions).
- The footer states how many universe names were actually screened.
- If nothing qualifies, the digest says so plainly rather than going quiet.

**Why there is no stop price.** The In-Sample 2022–2024 test measured both price stops and rejected both. A 2.5× ATR chandelier trail cut net profit factor from **1.59 to 0.99**; a wide −15% catastrophe stop cut CAGR from **19.7% to 13.3%** for no drawdown benefit. What worked was holding the basket to the 20-session rebalance, with the index regime as the only exit. The cards therefore publish the entry zone and the exit rule, and no price stop or price target at all. The −15% catastrophe stop is **not** enabled, because the evidence says it costs money.

**What the measured edge is — and what happened to it.** Variant B is a 20-session rebalance, no price stop, ≥₹50cr median turnover, entries gated on NIFTY 50 above **both** its 200-DMA and its 50-DMA.

| Window | Trades | Win % | Net PF | CAGR % | Max DD % | CAGR/DD | NIFTY 50 CAGR/DD |
|---|---|---|---|---|---|---|---|
| In-Sample 2022–2024 | 240 | 52.5% | 1.83 | 19.73% | 20.25% | 0.97 | 0.64 |
| **Out-of-Sample 2025–2026** | **70** | **48.6%** | **1.10** | **1.54%** | **7.87%** | **0.20** | **0.12** |

The single-shot out-of-sample read was spent on 2026-12-11 and **the edge did not hold**. CAGR fell from 19.73% to 1.54% — below NIFTY 50's own 1.83% over the same 458 sessions. Gross PF 1.18 became net PF 1.10, so 2026 delivery charges took 42% of the gross profit. The lane "beat" the index on CAGR/DD only because its regime filter sat in cash through 16 rebalances; dividing two near-zero returns by their drawdowns carries no information.

**Decision: HOLD.** `POSITIONAL_SWING_ACTIVE` stays unset and the picks stay research-only. The parameters must not be retuned to rescue that read — the sample is spent and no third window is held back. Full report: `.test-data/strategy-sprint/equity/positional-momentum-v1-OOS.md`.

### 2.8b Trade milestones (open BUY trades)

These messages cover only open 🟢 BUY trades of 1 lot. Each milestone is sent once per trade.

- **🛡️ MILESTONE (+0.6R) · MOVE SL TO BREAKEVEN:** the trade's net P&L reaches +0.6 times the risk amount, after charges. The message includes the post-tax breakeven price, which is the price where the trade ends flat after charges. Move the stop there in Upstox yourself.
- **🎯 APPROACHING T1 (85%+) · TRAIL STOP OR BOOK PARTIAL:** the live price has covered 85% of the distance from entry to Target 1. The level is `entry + 0.85 × (T1 − entry)`. Example: entry ₹100, T1 ₹140 → fires at ₹134. It applies to long BUY trades only, and never fires when T1 is not above entry.

### 2.9 System health, pause and failure alerts

These are the alert-channel rules. They are not separate Telegram headers.

- **A failed send on the exec-v1.2 lane.** The trade is marked `ALERT_FAILED`. The lane stops taking new entries until a later send succeeds. The app does not retry the failed alert.
- **Recovery.** The first send that succeeds after a failure sends one message: `ALERT_CHANNEL_DOWN: alert channel recovered; new entries resumed on all lanes.` New entries then resume on all lanes.
- **A failed send on the lab lanes.** The app releases the alert key, so the same alert is retried on the next cycle. The lab lanes do not pause.
- **Upstox connection warning on the dashboard.** During market hours, if the token is not usable, the dashboard shows a banner: the paper cycle cannot collect live data and you must reconnect. This is a dashboard banner, not a Telegram message. It is also reported by the health check.
- **Stale feed.** Quotes older than 30 s are refused by the depth gate. Books older than 5 s are flagged. I did not find a dedicated Telegram alert for this in the alert code. Check the Live Diagnostics card on `/scan`.

### 2.10 RESEARCH ONLY alerts (Swing-V1 and automated equity)

- **Header:** `🔬 [RESEARCH ONLY · 2021–2026 PF 0.58 — DO NOT TRADE LIVE]`, sent by `sendSwingPickAlert`.
- **Why they are never traded with real capital:** the Swing-V1 research rules are quarantined. The automated equity lanes (Equity-V1 to V7) are closed: Equity-V7's Lane 1 failed its in-sample test (profit factor 0.51), and Lane 2 was closed without an out-of-sample test.
- **What to do:** read them as research. Do not act on them.

### 2.11 Cheat sheet

| Alert | Meaning | Action |
|---|---|---|
| `🟢 [GUARDED 1-LOT CALIBRATION · MANUAL UPSTOX ONLY]` 🟢/🔴 `⭐ GRADE A+` | Real-money signal, green or blue, A+ or A. | One lot only, limit at or below Max entry, placed by you (section 3.1). |
| `🧪 [PAPER VALIDATION — DO NOT TRADE LIVE]` 🟢/🔴 `⭐ GRADE A+` | Paper signal. | Read the fill grade. Do not trade live. |
| `🏆 PROFIT TARGET HIT` / `🛑 POSITION CLOSED` | Exec-V1 paper close. | None. |
| `⚡ STRATEGY LAB ENTRY` (lane exec-v1.2) | exec-v1.2 paper entry. | Check the stop and the quote age. |
| `🛑 STRATEGY LAB EXIT` (reason `TIME_EXIT_45M`) | exec-v1.2 time exit. | If the trade was held 45 min with no ATR, check the feed. |
| `🟢`/`🔵` verdict over `⚡ STRATEGY LAB · OPTION RUNNER` | Runner entry, guarded calibration. | Section 3.1. |
| `⚪ PAPER / RESEARCH ONLY` over `⚡ STRATEGY LAB · 5M CANDLE` | Lab paper entry. | Research only. |
| `✅` / `🛑 STRATEGY LAB EXIT · <lane>` | Lab paper exit. | Read the kind and the net R. |
| `📊 STRATEGY LAB EOD SUMMARY` | Lab day summary, 15:32–16:00. | Read the gate counts. |
| `🌅 Pre-market check · 09:10 IST` says NOT VALID | Upstox token not usable. | Reconnect Upstox now. |
| `ALERT_CHANNEL_DOWN: alert channel recovered` | exec-v1.2 entries resumed after a failed send. | None. |
| `🔬 [RESEARCH ONLY …]` | Swing-V1 research pick. | Read only. |

---

## 3. Grading language and the 4-colour matrix

The app uses two separate grades. Never combine them in your head into one score.

### Conviction (setup quality): A+, A, B, C

- The existing `grade` on each candidate. It comes from the score, the risk-reward ratio and the confidence.
- Shown on Exec-V1 signal cards (`GRADE A+`) and on lab alerts (`Grade:`).

### Fill grade (execution quality): Prime, Standard, Rejected

Computed by `gradeCandidate` in `src/lib/recommendations/grade.ts` from two inputs:

| Fill grade | Spread (percent of mid) | Quote age | Result |
|---|---|---|---|
| **Prime** | 1.2% or less | 5 seconds or less | The entry is clean. |
| **Standard** | 2.5% or less | 30 seconds or less | The entry is allowed but not clean. |
| **Rejected** | Above 2.5% | Above 30 seconds | Blocked. |
| **Rejected** | Missing spread or quote age | — | Blocked (fail closed). |

Two more gates sit alongside the fill grade:

- **Max entry (`LTP ≤ Max Entry`).** Each entry card and alert shows a `Max entry` price, which is the most you should pay. The chaser refuses an entry it cannot cap. If the Max entry is `—` or `n/a`, do not chase the fill.
- **Quote freshness.** The depth gate refuses any book older than 30 seconds, and flags any book older than 5 seconds.

### The 4-colour decision matrix

The matrix is on screen: each `/scan` card and `/opportunities` option card leads with its verdict line (section 2.0). The live price is read on each page load. A card with no live quote waits. It never reads BUY.

| Colour | Verdict | Rule |
|---|---|---|
| 🟢 GREEN | `ACTIONABLE · BUY (1 LOT)` | Conviction A+ or A, fill Prime, live LTP at or below Max entry, daily breaker normal. |
| 🔵 BLUE | `WAIT` | Conviction A+ or A with a Standard fill, or Prime with no live LTP, or live LTP above Max entry. Good setup, not yet tradable. |
| 🟡 YELLOW | `SKIP` | Conviction B or C. Never sent to Telegram. |
| 🔴 RED | `DO NOT BUY · BLOCKED` | Any conviction with a **Rejected** fill, a daily loss lockout, or breaker status unknown. A Rejected fill always overrides conviction. |

### 3.0 The ₹5,000 daily circuit breaker counts real money

The daily loss breaker reads two books, not one:

- **The paper ledger**, as before.
- **Your real-money journal** (`.data/manual-trades.json`), where you record what you actually filled in Upstox. Orders are placed by hand, so the app cannot see them; recording them is what makes the breaker apply to real money.

Once today's combined realised loss reaches ₹5,000, every entry verdict flips to `🔴 DO NOT BUY · BLOCKED` and no Telegram entry alert is sent. A real-money win raises the remaining room again. If the journal file exists but cannot be read, the breaker fails closed.

Each record holds the underlying (NIFTY, BANKNIFTY or FINNIFTY only), the lane, the contract, the lots, an optional expiry (`YYYY-MM-DD`), and the realised net after charges once closed. An open record also drives the one-position-per-index warning on `/opportunities`. Writing to the journal never places, changes or cancels an order.

### 3.0a Manual exit reminder on Telegram (14:20 expiry / 15:05 daily)

While any real-money position is open, the bot sends `⏰ MANUAL EXIT REMINDER · SQUARE OFF BEFORE AUTO-CLOSE` so you close it yourself instead of paying Upstox to auto-square-off:

- **14:20 IST** when an open position expires today. The broker closes expiring contracts well before the bell and bills the charges to you.
- **15:05 IST** for every other open position, leaving 25 minutes before the 15:30 close.

Both can fire on the same day if you hold an expiring and a non-expiring contract at once; each message lists only its own contracts. Each slot sends at most once per IST day. A failed send releases the slot, so the next 20-second tick retries rather than losing the reminder. Nothing is sent on a non-trading day or when nothing is open.

**What counts as open.** An un-closed entry in your real-money journal, and any still-open Exec-V1 or Option Runner paper position on NIFTY, BANKNIFTY or FINNIFTY (you mirror those alerts by hand, so an open paper position usually means an open real one). Record the `expiry` on your journal entry to get the 14:20 slot; without it the entry falls to 15:05.

**Log the exit.** The reminder cannot see your Upstox account. After you square off, record it in the journal so the ₹5,000 breaker stays accurate.

### 3.1 One-lot manual calibration rules

These rules apply only to a green or blue real-money verdict, which carries the guarded label.

- **Scope.** Exec-V1 single-leg and Option Runner on NIFTY, BANKNIFTY and FINNIFTY. Nothing else. Paper lanes are never calibration trades.
- **One lot.** The lot size is on the alert (`Qty: N (1 lot)`). Do not add lots.
- **Limit order at or below Max entry.** Place a LIMIT order yourself on Upstox at or below the `Max entry` on the alert. Never a market order. If the live LTP is above Max entry, do not chase.
- **You place it.** The app places no broker orders. Every order is your manual action on Upstox.
- **Blocked by the daily breaker.** A daily loss lockout (₹5,000 or −2R on the day) or an unknown breaker status turns the verdict red. Do not place an order then.
- **Alert channel down.** While the app reports `ALERT_CHANNEL_DOWN`, its manual entry routes refuse new entries. Hold your own orders too until it recovers.
- **Lot size check.** Max entry uses the lot the provider supplied on the contract whenever it is present and positive. Only when the provider omits it does the app use the table in section 3.2. Check the contract size on Upstox before a calibration day (section 7, gap 14).

### 3.2 Index lot sizes (active 2026 table)

One table drives every live fallback: `src/lib/services/indexLotSizes.ts`. Scan, opportunities, the collector, the tracked-picks calculator and every Telegram builder read it.

| Index | Lot (units) | Used when the provider omits the lot |
|---|---|---|
| NIFTY | 65 | yes |
| BANKNIFTY | 30 | yes |
| FINNIFTY | 60 | yes |
| MIDCPNIFTY | 120 | yes |
| SENSEX | 20 | yes (25 from 2027-01-01, dated in the same file) |
| BANKEX | 30 | yes |

- The provider's lot always wins when it is positive, so a SENSEX alert shows the lot Upstox sends.
- If the provider's two sources disagree, the lot is unknown and nothing is sized. The table never overrides a disagreement.
- An index that is not in the table has no lot: no Max entry, no BUY.
- The historical lot schedule used for backtests (`research/indexCalendars.ts`) is not used for live sizing.

---

## 4. Stops and dynamic exits (how a trade is protected)

Exec-v1.2 protects a trade in layers. Each layer is a separate check. A missing input switches its own check off, and the other layers still protect the trade.

### Layer 1: underlying structure stop (not wired)

- **Intended:** exit when the underlying index closes through a level, the tighter of the opening-range trigger and VWAP, and at least 0.3 ATR from the entry spot.
- **Current state:** the logic exists in `execPostEntry.ts`, but the engine does not call it. Index VWAP is null in the snapshot the engine reads, so the level cannot be computed. Deferred to v1.2.1.
- **What you will see:** the entry alert shows `underlying invalidation @ n/a`.

### Layer 2: hard premium brake (active)

- **Rule:** exit if the option premium falls **18%** below entry. On an expiry day the threshold is **15%**.
- **Trigger:** premium at or below entry × (1 − 18%), or × (1 − 15%) on expiry.
- **Reason label:** `PREMIUM_STOP`.
- **Note:** the exit fills at the order book, so the real loss can be a little larger than the threshold.

### Layer 3: dynamic exits (active)

**Net R** means realised or unrealised profit in units of the risk at entry, after charges. `+1R` is one unit of risk. Charges are the 2026 schedule.

| Exit | Arms when | Exits when | Label |
|---|---|---|---|
| **Breakeven floor** | Peak net R reaches **+0.6R**. | The trade falls back to entry + round-trip charges + the 75th-percentile exit slippage. | `BREAKEVEN_STOP` (stop above entry) |
| **Profit lock** | Peak net R reaches **+0.9R**. | Giveback from peak reaches **45%** before 14:00, **35%** from 14:00. | `PROFIT_LOCK_EXIT` |
| **TIME_STOP** | Trade held **45 minutes**, and net R below **+0.3R**, and T1 reachability below **0.4**, and the breakeven floor not armed. | The time stop fires. | `TIME_STOP` |

Notes on each:

- **Breakeven floor.** The exit slippage figure is the 75th percentile of the last 100 exec-v1.2 exits. Until there are 20 exits, the app uses a static fraction. The breakeven floor has **no extra 0.5% buffer** in exec-v1.2 (see section 7).
- **Profit lock.** The threshold tightens at 14:00 IST. A trade that peaks at +1.0R and falls back to +0.55R before 14:00 exits. After 14:00 the same exit happens at +0.65R or lower.
- **TIME_STOP reachability.** The app estimates how far the underlying can still move before 15:10, using the 5-minute ATR scaled to the minutes left. It divides that by the move T1 still needs. Below 0.4, T1 is unlikely, so the trade is closed.
- **TIME_STOP fallback.** If the ATR is not available (a feed gap), the 45-minute exit fires unconditionally. The alert reason is `TIME_EXIT_45M`. The log line uses the label `TIME_STOP_ATR_NULL`. The alert does not show that label.

### Lab-only exits (not applied to exec-v1.2)

- **MOMENTUM_FADE_EXIT.** Runs only on the lab lanes. Exits when at least 40% of the window has passed, the T1 needs more than 2.5× the expected remaining move, and the 5-minute structure has broken. It is not applied to exec-v1.2.
- **Lab time exits.** Some lab profiles carry a 25-minute time exit. The lab alert shows time exits as `EOD_EXIT`.

### Daily guard

- **Lockout.** The execution guard locks new entries for the day when today's realised plus unrealised loss reaches **−2R or ₹5,000**. Source: `src/lib/execution/executionGuard.ts`. Confirm the exact behaviour on the Readiness page before relying on it.

---

## 5. Screen-by-screen walkthrough

The sidebar is set in `src/lib/navigation.ts`. The first group is the daily workflow. Everything else sits under Advanced.

### Daily workflow

- **Overview (`/`).** The starting page each morning. Check the lane status here first. (Page contents were not re-read for this manual.)
- **Positional Swing (30 Days) card on `/overview`.** Its own lane, `Positional-Momentum-V1 (30 Days)`, deliberately separate from the retired `Swing-V1` 3–5 day lane so the two records are never mixed.
  - **Lane status.** `⚪ OOS FAILED — RESEARCH ONLY (₹0)` by default, because validation is finished rather than pending: the single-shot 2025–2026 out-of-sample read was spent on 2026-12-11 and the edge did not hold. `POSITIONAL_SWING_ACTIVE` is deliberately unset and should stay that way. The flag still exists (`=1` would show `🟢 ACTIVE · 30 DAY SWING`, and only the exact value `1` promotes it), but setting it is not supported by the evidence.
  - **Regime.** NIFTY 50 above its 200-DMA means new positional longs are allowed. Below it is cash protection. Short or missing index history reads as unknown and opens nothing (fail closed).
  - **Picks.** Up to five 🟢 BUY names scoring QVM 75 or above, each with `Horizon: 30 Calendar Days (20 Sessions)`, the entry zone and `Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit`, plus a link to `/long-term`. No price stop and no price target are shown.
  - **Where the data comes from.** The 15:40 post-market scan writes a snapshot; the card reads it. The home page never runs a universe scan of its own. Before the first scan the card says it has nothing yet, and a snapshot from an earlier day is dated as such.
- **Opportunities (`/opportunities`).** Option cards for the day. A card shows `⚠️ ALREADY EXPOSED ON THIS INDEX` when your real-money journal has an open position on the same underlying, so overlapping Exec-V1 and Option Runner alerts cannot be taken twice on one index. It is a warning, not a block: the app cannot see your real Upstox book, only what you recorded. Each card shows the money: entry, `Max entry`, stop, target, and net ₹ at target and at stop after 2026 charges. The lab panel and research scanners are collapsed by default.
- **Paper Trading (`/paper-trading`).** The virtual account: open and closed trades, the simulated fills and the realised P&L. This is the ledger; nothing here is a live position.
- **Opportunity Journal (`/opportunity-journal`).** A record of every opportunity the app saw, what it decided, and why. Use it to check a decision after the fact.
  - **Market session audit table.** One row per IST session date. Two columns worth watching:
    - **Auth-skipped.** Collect cycles that made no Upstox call at all because the credential did not verify. The cycle checks auth once at the start, so a broken session costs one line here instead of a hundred identical API errors. Amber when non-zero: reconnect Upstox.
    - **No LTT.** Contracts rejected *only* because Upstox omitted `lastTradeTime` while the depth book was fresh. The rejection still stands (the app will not trade an unverifiable quote), but this column tells you whether missing trade timestamps alone are silencing your alerts.
- **Strategy Readiness (`/readiness`).** The progress toward the sample size for each rule set. The exec-v1.2 readiness count counts **closed** trades only, against a milestone of 250.
- **Long-Term Stocks (`/long-term`).** The long-term stock screen. Research output, not a trading signal. Badged `MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING`.
  - **My Portfolio Health** (above the screen). Read-only, from your Upstox long-term holdings. If Upstox is unavailable, it falls back to `.data/stock-holdings.csv` (`symbol,quantity,avg_price`). If neither is available, it says so and shows no ratings.
    - **🟢 HOLD / ACCUMULATE:** price above the 200-day EMA, valuation (P/E and P/B) at or below the sector median, pledge at or below 15%, and no corporate event within three sessions.
    - **🟡 WATCH / REVIEW:** valuation above the sector median, price below the 200-day EMA, or a corporate event within three sessions. Any missing input also gives WATCH.
    - **🔴 TRIM / EXIT:** pledge above 15%, or price below the 200-day EMA together with elevated valuation.
    - **NO RATING (grey):** data is missing for that stock (no token, not equity, no ISIN, or a failed lookup). It is never guessed.
  - **Market Screener (NSE Universe)** (a section of its own, above the stock lookup). The same chips run across the whole long-term NSE universe, not only your holdings, and each row carries an institutional QVM score.
    - **QVM score (0–100).** A deterministic composite: 40% volatility-adjusted momentum, 30% value, 30% quality. Each part is a fixed transform of that stock's own numbers, so a score never moves because another stock's did.
      - **Momentum:** (6-month return + 12-month return) divided by annualised daily volatility, skipping the most recent 5 sessions. This is the NSE `Nifty 200 Momentum 30` construction.
      - **Value:** P/E and P/B against the sector median. 0.6× the median scores 100; 1.6× scores 0.
      - **Quality and safety:** ROE, debt-to-equity, promoter pledge and price against EMA200.
    - **Badges.** 🟢 BUY / ACCUMULATE needs QVM 70 or above, price above EMA200 and complete data. 🔴 AVOID / EXIT on pledge above 15%, QVM below 40, or below EMA200 with a stretched valuation. 🟡 HOLD / WATCH otherwise. Incomplete data is capped at 🟡 and never goes green.
    - **No score at all** when there are fewer than 257 clean daily closes, when the series is flat (stale data), or when an unadjusted split sits in the lookback. The row reads `QVM n/a` rather than guessing.
    - **Momentum Leaders (NSE Vol-Adjusted 6M/12M)** is a chip of its own: volatility-adjusted momentum of 1.0 or more.
    - **`Horizon: 30 Calendar Days (20 Sessions)`** appears on every 🟢 row, with the entry zone and `Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit`. This replaces any shorter 5–6 day swing label, and no price stop or target is shown.
    - **Coverage is capped per page load.** Each stock costs an Upstox bars call and a quote call, so the screen reads a slice (30 by default) and states `Screened N of M universe names`. It is not a full-market scan on every load.
  - **Screener chips on My Portfolio Health** (All, Fundamentally Strong, Daily Breakout, Volume Shocker, Golden Crossover, Oversold, Momentum Leaders) filter the held stocks only.
    - **Fundamentally Strong:** debt-to-equity at or below 0.5 and ROE at or above 15%.
    - **Daily Breakout:** close above the prior 20-session high.
    - **Volume Shocker:** volume at least 2× the 20-session average, with a higher close.
    - **Golden Crossover:** 50-day SMA at or above the 200-day SMA.
    - **Oversold:** RSI(14) at or below 30.
- **Mutual Funds (`/mutual-funds`).** Your holdings from `.data/mf-holdings.csv`. Each lot is badged LTCG or STCG by its 12-month anniversary. An overlap flag appears when two funds share more than 35% of holdings. Allocation drift is flagged per scheme.
- **Saved Picks (`/saved-picks`).** Picks you saved for tracking.
- **Settings (`/settings`).** Configuration.

### Advanced (under the Advanced drawer)

- **Lanes & Readiness (`/overview`).** Per-lane status and the readiness counts. It is the detailed view behind the daily Overview.
- **Scan (`/scan`).** The scan page. It holds the **Live Diagnostics** card, which shows the bot depth-health indicator (green, red, or unknown). The bot writes `.data/bot-depth-health.json` every 30 seconds. If the file is missing, the indicator shows unknown. Each candidate card leads with its verdict line, then shows the conviction and fill grade (section 3), `Max entry` and `Live LTP`. The live price is a fresh Upstox quote read on each page load. With no session or no quote, the card waits.
- **Recommendation (`/recommendations`) and Recommendation Debug (`/recommendation-debug`).** Candidate lists with the reasons each one passed or failed.
- **Options Data Audit (`/options-audit`).** Data-quality checks on the options feed.
- **System Health (`/system-health`).** Health checks. The health checker reports the token status and the frozen-strategy hash (`src/app/api/health/healthChecker.ts`). Page contents were not re-read for this manual.

Other Advanced pages (backtest, walk-forward, performance, news, research labs, strategy validators, option history, market history) are research and reporting tools. None of them places a trade.

---

## 6. Troubleshooting and FAQ

**Why does `/readiness` show 0 closed trades when the ledger has open trades?**
The readiness count and the 250-trade milestone count closed trades only. An open trade does not count until it closes. The EOD summary says the same: `Readiness ledger: N / 250 closed trades`.

**Why are the automated stock strategies (Equity-V1 to V7) permanently closed?**
Equity-V7 Lane 1 failed its in-sample test (profit factor 0.51). Lane 2 was closed without an out-of-sample test. The automated equity research is finished. This is from the project notes, not re-checked in code for this manual.

**What happens if the India VIX feed fails?**
The 5M Candle lane's VIX gate **fails open**: when the VIX quote is unavailable, the gate passes the signal and logs `vix_unavailable_pass`. This is the opposite of the project's usual fail-closed rule. If you want it to fail closed, that is a code change and needs a decision first.

**Telegram alerts have stopped arriving. What do I check?**
1. Is the 09:10 pre-market check in the chat today? If not, the bot or the Render web process may be down. Check the bot heartbeat and the web app.
2. Check `TELEGRAM_BOT_TOKEN` and the chat ID are set. Without them, every send fails and is recorded as `ALERT_FAILED`.
3. On the exec-v1.2 lane, look for `ALERT_FAILED` on the trade. While the lane is paused, new entries do not open. The next successful send sends `ALERT_CHANNEL_DOWN: … new entries resumed`.
4. A lab alert that failed is retried on the next cycle. It is not lost, but it may arrive late.

**Why does an exec-v1.2 alert show `n/a` in some fields?**
Those fields are not wired yet: underlying invalidation, the breakeven floor price, RVOL, the profit-lock threshold, the ledger open counts, and the entry slippage. The alert still sends, because a partial alert is better than none. See section 7.

**Why is there no exec-v1.2 end-of-day summary?**
The exec-v1.2 summary renderer exists but is not called. The only end-of-day digest sent is the Strategy Lab EOD summary (section 2.7). See section 7.

---

## 7. Known gaps

These are differences between the design notes and the code as of `89c5dbcc`. Each one is a real limit you should know about.

1. **Layer 1 (underlying structure stop) is not wired.** Index VWAP is null in the snapshot the engine reads. Deferred to v1.2.1. Alerts show `underlying invalidation @ n/a`.
2. **The breakeven floor has no 0.5% buffer in exec-v1.2.** The engine passes a buffer of 0. The floor is entry + charges + p75 exit slippage only. Decide whether the 0.5% buffer should be added before relying on the floor.
3. **The exec-v1.2 EOD summary is not sent.** `renderEodSummary` and `shouldSendEod` exist and have no callers. The end-of-day digest that is sent is the Strategy Lab EOD summary.
4. **The Exec-V1 signal card shows the paper header unless it is green or blue on a real-money lane, and it still shows "45m Theta Stop".** Green and blue real-money signals carry the guarded label (section 2.1). Paper signals and B/C signals keep the paper header. The 45-minute line is the exec-v1.1 rule, not exec-v1.2 TIME_STOP.
5. **The TIME_STOP fallback shows `TIME_EXIT_45M` in the alert.** The label `TIME_STOP_ATR_NULL` appears in the log only.
6. **The exec-v1.2 exit alert header is always the stop sign.** Winners and losers both show `🛑 STRATEGY LAB EXIT`. The lab exit alert uses `✅` for a positive net.
7. **Several alert fields are `n/a` in exec-v1.2:** underlying invalidation, breakeven floor price, RVOL, profit-lock threshold, ledger open counts, and entry slippage. Entry slippage is recorded on the trade but not shown.
8. **The 4-colour matrix is on screen** on `/scan` and `/opportunities` (2026-12-11). Its live price is read on each page load and is not stored.
9. **MOMENTUM_FADE_EXIT is lab-only.** It is not applied to exec-v1.2.
10. **Layer 2 and TIME_STOP use `execPostEntry.ts`, which is a new module.** The lab's `postEntryManager.ts` is unchanged.
11. **The VIX gate fails open** when the quote is unavailable (section 6). This conflicts with the project's fail-closed rule and needs a decision.
12. **Manual entries respect the exec-v1.2 pause gate** (commit `7d184ed8`). While the alert channel is down, the manual entry routes refuse new entries.
13. **Monday E2E checks still open:** `TIME_STOP` fires on fresh ATR; `TIME_EXIT_45M` appears only on real feed gaps; `entry_quote_age_ms` is non-null in the ledger; the Telegram pause guard works; the bot depth file is written when the bot runs; a live LTP and a Max entry show on a `/scan` card during market hours.
14. **Fallback lot sizes can be stale.** Max entry on `/scan` prefers the provider's lot stored on each opportunity. Records made before that was stored fall back to the shared table in section 3.2 (`indexLotSizes.ts`, from NSE circular NSE/FAOP/70616 for NIFTY, BANKNIFTY and FINNIFTY). Verify the contract size on Upstox before relying on a Max entry from an older record.
15. **No connected Upstox session, no live LTP.** Every `/scan` card then waits, and a notice says why.
16. **Discord is not filtered by the verdict.** Grade B and C signals still go to Discord.
17. **Signals with no quote time or spread grade Rejected, and are not sent to Telegram.** Some live chains carry no last-trade time, so their signal alerts are held back. Check how often this happens before the calibration week.
18. **Lab exit alerts for trades held over 24 hours were dropped.** Fixed in `177e7c5b`: the entry alert is now recorded on the trade, so exits survive the 24-hour claim expiry. Trades entered before that change have no flag and still use the old claim, so their late exits can still be dropped.
19. **Portfolio Health limits.** Corporate events come from the stored corporate-actions list, which may not carry results dates. Screener presets run on held stocks only.
20. **Depth-health on Render depends on the bot.** The bot runs only when `TELEGRAM_BOT_TOKEN` is set. Without it, the depth record is not written.
21. **Neither 2026 equity model is live. One is refuted outright; the other cleared In-Sample and then failed out-of-sample.** Reports are in `.test-data/strategy-sprint/equity/`.
    - **Intraday-SIP-V1** (Zarattini–Barbon–Aziz 5-minute opening-range breakout): **REFUTED / CLOSED (₹0)**, permanently. Every configuration finished with net profit factor below 1.0; gross profit factor was about 1.0, so charges alone sank it. Tested on the 50 NSE stocks with local 1-minute history for 2022–2024. No live intraday stock alerts are built for it, and none will be.
    - **Positional-Momentum-V1** (volatility-adjusted momentum, 30-day hold): price stops destroy the edge. The 2.5× ATR trail gives net PF 0.72–0.99 and a negative CAGR; a −15% catastrophe stop costs 6.5 points of CAGR for no drawdown gain. Held to the 20-session rebalance and gated on NIFTY 50 above both its 200-DMA and its 50-DMA (Variant B), it cleared the In-Sample bar at net PF 1.83, 19.7% CAGR, 20.3% drawdown, 0.97 CAGR per unit of drawdown against NIFTY 50's 0.64. **The single-shot 2025–2026 out-of-sample read (spent 2026-12-11) refuted it**: 70 trades, net PF 1.10, 1.54% CAGR against the index's own 1.83%, charges taking 42% of gross. **Not graduated, HOLD, do not retune** — the sample is spent.
    - Nothing from either model feeds an automated order. The `/long-term` screener and the 15:40 digest surface the ranking as research only.
22. **Both equity out-of-sample budgets are now spent or closed.** Positional-Momentum-V1 Variant B's single-shot 2025–2026 read was taken on 2026-12-11 and failed (see gap 21); the script refuses to run it again while the report exists. Intraday-SIP-V1 never earned an OOS read and is closed. There is no third held-back window for either model, so no further parameter search on 2025–2026 is legitimate.
23. **The equity research data has limits.** The daily universe has no corporate-action adjustment applied (a one-day move above 35% is refused a score instead), and both datasets are today's listed names, so neither test sees a stock that died.
