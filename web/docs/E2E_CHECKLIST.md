# E2E checklist: exec-v1.2 go / rollback

Run after the bot restart. Two paths. Path A is the panel. Path B is the log. **If the panel says pass but the log says fail, trust the log.** The panel is a convenience; the log is the truth.

## Path A: Live Diagnostics panel (preferred)

1. Restart the bot: `npm run bot:runner` (from `web/`). Its depth writer writes `web/.data/bot-depth-health.json` every 30 s.
2. Open `/scan?debug=1` in a **real browser on a real device**. Headless capture does not run the poll, so it cannot show live updates.
3. Read both indicators, **Next** and **Bot**. Both must be **green** (source=websocket, deltaMs < 5000) within the same reading, and the reading must update every 5 s (the server clock advances).
   - Next is the Next server's own stream. It is green only when the Next server has a live stream (for example after login, or with the app open). If Next is red with `source=none`, open the app's stream (any page with the live header) and re-check.
   - **PASS:** both green.
4. **ROLLBACK** to exec-v1.1 and take debug offline if either indicator is **red**, meaning source=none, source=stale, source=unknown, or deltaMs >= 30000.
5. If **Bot is grey** (`source=missing`), the writer is not deployed or the bot is not running. Go to Path B. Do not read grey as pass.

## Path B: grep the bot log (fallback)

Use this if the panel is unreliable, or Bot is grey.

1. Grep the bot log for the null-stamp rate line:
   `grep DEPTH_STAMP_NULL_RATE <bot log> | tail -3`
   Each line is JSON with `rate` (a fraction) and `widenPrewarmCandidate`. The log file is wherever you redirect the output of `npm run bot:runner`.
2. **PASS:** the `rate` value is below 0.2 on each of the last 3 lines.
3. **ROLLBACK:** any of the last 3 lines has `rate` of 0.2 or more, or there are no lines at all.

## Notes

- The log field is `rate`, not `nullRate`. Thresholds match `liveOpportunityCollector.ts`: `warn` is logged above 0.2.
- Confirm the bot file exists after the restart: `ls web/.data/bot-depth-health.json`. If it is missing after the bot is up, Bot is grey: go to Path B.
- Screenshots in `web/docs/screenshots/` are server-render captures. They are not evidence of a live panel. See the README there.
