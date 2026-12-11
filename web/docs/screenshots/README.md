# Screenshots

Screenshots are server-render captures. Interactive polling (live deltaMs updates) is not exercised in headless capture. Tomorrow's E2E check runs in a real browser on a real clock. Do not confuse a green screenshot with a green live panel.

/overview is a client-heavy page; headless capture shows only the loader. Verify interactively.

## Files

- `scan-debug-fixture.png`: `/scan?debug=1` with the bot file missing (current reality). Next: red, source=none. Bot: grey, source=missing.
- `scan-debug-green.png`: bot file fresh, source=websocket, deltaMs about 2 s. Next still red (this process has no quotes).
- `scan-debug-bot-red.png`: bot file stale (written 90 s ago). Bot: red, source=stale.
- `scan-debug-bot-grey.png`: no bot file. Bot: grey, source=missing. Same state as `scan-debug-fixture.png`; kept as the named grey capture.
- `scan-debug-bot-unknown.png`: malformed bot file. Bot: red, source=unknown (fail-closed).

## How they were captured

- Dev server on port 3123 with a fixture ledger in scratch, not live data.
- Bot file path overridden with `BOT_DEPTH_HEALTH_FILE` to a scratch file. The reader opens it on every request, so each state was set by writing the file and reloading the page.
- The panel is server-rendered, so each capture shows the server's reading for that file state.
- Captures were taken after the page finished loading; a first capture right after navigation sometimes shows only the client loader.
