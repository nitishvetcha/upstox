// Render production entrypoint: runs Next.js server AND Telegram Market Bot runner concurrently.
// Features:
// 1. Stream chunk line-buffering (guarantees warnings split across chunks are never misclassified).
// 2. Selective harmless warning filtration (Node SQLite experimental warning routed to stdout as notice).
// 3. Unmasked genuine stderr preservation (genuine errors remain on process.stderr for Render alerts).
// 4. Child process crash supervision & bounded auto-restart with exponential backoff for BOT-RUNNER.
// 5. Sliding-window restart budget: resets retry count after 15 minutes of uninterrupted stability.
// 6. Fatal exit propagation: Next.js crash or exhausted bot retries exit container with code 1.
// 7. Global unhandledRejection / uncaughtException handlers with exit code 1 propagation.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { dueHeartbeatSlot, dueMonthlyPick, recordHeartbeatSent } from "./lib/heartbeatSchedule.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webDir = path.resolve(__dirname, "..");
process.chdir(webDir);

const port = process.env.PORT || "10000";
const host = "0.0.0.0";

console.log("==================================================================");
console.log(`  STARTING RENDER PRODUCTION SUPERVISOR (PORT ${port})`);
console.log("==================================================================");

let shuttingDown = false;
const children = new Map(); // label -> childProcess

// Specific list of known benign Node.js runtime diagnostic warnings
const BENIGN_WARNING_PATTERNS = [
  "ExperimentalWarning: SQLite is an experimental feature",
  "Use `node --trace-warnings ...` to show where the warning was created",
  "(node:", // Node experimental warning prefix
];

function isBenignWarning(text) {
  return BENIGN_WARNING_PATTERNS.some((pat) => text.includes(pat));
}

/**
 * Creates a stream chunk line buffer accumulator.
 * Buffers partial lines across chunk boundaries so log analysis is strictly line-atomic.
 */
function createLineBuffer(onLine) {
  let remainder = "";
  return (chunk) => {
    const text = remainder + chunk.toString();
    const lines = text.split("\n");
    remainder = lines.pop() ?? ""; // last element is either incomplete line or empty string
    for (const line of lines) {
      if (line.trim().length > 0) {
        onLine(line);
      }
    }
  };
}

function handleChildLine(line, label, isStderr) {
  if (!isStderr) {
    const prefix = line.startsWith(`[${label}]`) ? "" : `[${label}] `;
    process.stdout.write(`${prefix}${line}\n`);
  } else {
    if (isBenignWarning(line)) {
      // Demote known benign Node.js warning to stdout notice
      process.stdout.write(`[${label}:notice] ${line}\n`);
    } else {
      // Genuine error / exception: PRESERVE ON STDERR so Render flags and alerts fire!
      process.stderr.write(`[${label}:error] ${line}\n`);
    }
  }
}

// 1. Start Next.js web application
function startNextServer() {
  console.log(`[RENDER] Spawning Next.js server on ${host}:${port}...`);
  const nextBin = path.join(webDir, "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [nextBin, "start", "-H", host, "-p", port], {
    cwd: webDir,
    env: { ...process.env, PORT: port, HOST: host },
    stdio: ["ignore", "pipe", "pipe"],
  });

  children.set("NEXT-WEB", child);
  const outBuffer = createLineBuffer((line) => handleChildLine(line, "NEXT-WEB", false));
  const errBuffer = createLineBuffer((line) => handleChildLine(line, "NEXT-WEB", true));

  child.stdout?.on("data", outBuffer);
  child.stderr?.on("data", errBuffer);

  child.on("exit", (code, signal) => {
    const exitMsg = `[NEXT-WEB] Process exited with code ${code ?? signal}`;
    if (!shuttingDown) {
      process.stderr.write(`[SUPERVISOR:FATAL] ${exitMsg}. Web server terminated unexpectedly! Exiting container.\n`);
      process.exit(code ?? 1);
    } else {
      console.log(exitMsg);
    }
  });
}

// 2. Start Telegram Market Bot & Schedule Runner with crash supervision
let botRestartCount = 0;
const MAX_BOT_RESTARTS = 3;
const STABLE_UPTIME_RESET_MS = 15 * 60 * 1000; // 15 minutes of stability resets retry budget
let botLastStartTime = 0;
let botRestartTimer = null;

function startBotRunner() {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.warn("[RENDER] WARNING: TELEGRAM_BOT_TOKEN not configured; skipping bot runner.");
    return;
  }

  botLastStartTime = Date.now();
  console.log(`[RENDER] Spawning Telegram Market Bot & Schedule Runner (attempt ${botRestartCount + 1}/${MAX_BOT_RESTARTS + 1})...`);
  const child = spawn(process.execPath, ["--no-warnings", "--import", "tsx", "scripts/run-telegram-market-bot.ts"], {
    cwd: webDir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  children.set("BOT-RUNNER", child);
  const outBuffer = createLineBuffer((line) => handleChildLine(line, "BOT-RUNNER", false));
  const errBuffer = createLineBuffer((line) => handleChildLine(line, "BOT-RUNNER", true));

  child.stdout?.on("data", outBuffer);
  child.stderr?.on("data", errBuffer);

  child.on("exit", (code, signal) => {
    const exitMsg = `[BOT-RUNNER] Process exited with code ${code ?? signal}`;
    if (shuttingDown) {
      console.log(exitMsg);
      return;
    }

    process.stderr.write(`[SUPERVISOR:ERROR] ${exitMsg}\n`);

    // Check if the bot was running stably for >= 15 minutes before crashing
    const uptime = Date.now() - botLastStartTime;
    if (uptime >= STABLE_UPTIME_RESET_MS) {
      console.log(`[SUPERVISOR] BOT-RUNNER ran stably for ${Math.round(uptime / 60000)}m. Resetting restart counter.`);
      botRestartCount = 0;
    }

    if (botRestartCount < MAX_BOT_RESTARTS) {
      botRestartCount++;
      const backoffMs = botRestartCount * 2500; // 2.5s, 5.0s, 7.5s
      console.log(`[SUPERVISOR] Scheduling BOT-RUNNER restart in ${backoffMs}ms (retry ${botRestartCount}/${MAX_BOT_RESTARTS})...`);
      botRestartTimer = setTimeout(() => {
        if (!shuttingDown) startBotRunner();
      }, backoffMs);
    } else {
      process.stderr.write(
        `[SUPERVISOR:FATAL] BOT-RUNNER exceeded maximum restarts (${MAX_BOT_RESTARTS}). Exiting container so Render triggers alert and fresh boot.\n`
      );
      process.exit(1);
    }
  });
}

// Heartbeat and lock persistence for Render supervisor
function updateRunnerHeartbeat(extra = {}) {
  try {
    const dataDir = path.join(webDir, ".data");
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const now = new Date();
    const lockPayload = {
      pid: process.pid,
      updatedAt: now.toISOString(),
      heartbeat: now.getTime(),
      status: "RUNNING",
      runner: "RENDER_SUPERVISOR_IN_PROCESS",
      ...extra,
    };
    const lockJsonPath = path.join(dataDir, "paper-trading-lock.json");
    const tmpJsonPath = path.join(dataDir, `paper-trading-lock-${Date.now()}.tmp`);
    fs.writeFileSync(tmpJsonPath, JSON.stringify(lockPayload, null, 2), "utf8");
    fs.renameSync(tmpJsonPath, lockJsonPath);

    fs.writeFileSync(path.join(dataDir, "paper-live.lock"), String(process.pid), "utf8");
  } catch (err) {
    console.warn(`[RENDER:HEARTBEAT_WARN] Could not update lock files: ${err.message}`);
  }
}

function cleanupLocks() {
  try {
    const lockJsonPath = path.join(webDir, ".data", "paper-trading-lock.json");
    if (fs.existsSync(lockJsonPath)) fs.unlinkSync(lockJsonPath);
    const lockPath = path.join(webDir, ".data", "paper-live.lock");
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {}
}

// 3. Autonomous In-Process Paper Cycle Loop
let paperCycleTimer = null;
let paperCycleInFlight = false;

function startPaperCycleRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) {
    console.log("[RENDER] NOTICE: SCHEDULER_TOKEN not set; skipping autonomous paper cycle runner.");
    return;
  }

  console.log("[RENDER] Spawning Autonomous Paper Cycle Loop (every 60s during market hours, in-flight lock)...");
  updateRunnerHeartbeat({ lastCycleAt: new Date().toISOString() });

  const runCycle = async () => {
    if (shuttingDown || paperCycleInFlight) return;
    paperCycleInFlight = true;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/automation/paper-cycle`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        // Longer than the cycle's bounded stages (restore and the checkpoint deadline), so a slow healthy cycle is not aborted.
        signal: AbortSignal.timeout(150000),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        // The previous cycle is still running in this process: skipping is correct, not a failure.
        console.log("[PAPER-CYCLE:SKIP] previous cycle still running");
      } else if (data.skippedClosedMarket) {
        // Weekend or overnight window with no intraday position: the cycle made no Supabase or Upstox call.
        console.log("[PAPER-CYCLE:SKIP] closed window, no open intraday position");
        updateRunnerHeartbeat({ lastCycleAt: new Date().toISOString(), market: "CLOSED" });
      } else if (res.ok) {
        const c = data.collect ?? {};
        const m = data.monitor ?? {};
        const t = data.telemetry ?? {};
        // skipped lists the stages that made no market or Upstox call, with the reason (e.g. NSE_CLOSED, UPSTOX_TOKEN_UNAVAILABLE).
        const skipped = Object.entries(data.stages ?? {})
          .filter(([, s]) => s?.detail?.skipped)
          .map(([name, s]) => `${name}:${s.detail.skipped}`)
          .join(",") || "none";
        console.log(`[PAPER-CYCLE:OK] market=${c.market ?? "OPEN"} created=${c.created ?? 0} dup=${c.duplicates ?? 0} eval=${m.evaluated ?? 0} updated=${m.updated ?? 0} checkpointed=${data.checkpointed ?? false} checkpointBytes=${t.checkpointBytes ?? 0} restoredFromCache=${t.restoredFromCache ?? false} skippedUnchanged=${t.skippedUnchanged ?? false} skipped=${skipped}`);
        updateRunnerHeartbeat({
          lastCycleAt: new Date().toISOString(),
          market: c.market ?? "OPEN",
          checkpointed: data.checkpointed ?? false,
        });
      } else {
        console.warn(`[PAPER-CYCLE:WARN] HTTP ${res.status}: ${data.error ?? "cycle error"}`);
        updateRunnerHeartbeat({ lastCycleError: data.error ?? `HTTP ${res.status}` });
      }
    } catch (e) {
      if (!shuttingDown) {
        console.warn(`[PAPER-CYCLE:ERROR] ${e.message}`);
        updateRunnerHeartbeat({ lastCycleError: e.message });
      }
    } finally {
      paperCycleInFlight = false;
    }
  };

  // Trigger non-blocking server cache warmup 3s after Next.js starts listening
  setTimeout(() => {
    if (!shuttingDown) {
      fetch(`http://127.0.0.1:${port}/api/market/warm`, { headers: { "x-scheduler-token": process.env.SCHEDULER_TOKEN ?? "" }, signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  }, 3_000);

  // Wait 12 seconds after Next.js starts listening before first execution
  setTimeout(() => {
    if (!shuttingDown) {
      void runCycle();
      paperCycleTimer = setInterval(() => {
        void runCycle();
      }, 60_000); // every 60 seconds; paperCycleInFlight prevents overlap
    }
  }, 12_000);
}

// 4. Autonomous In-Process Stock Scan Loop (every 5m during NSE hours)
let stockScanTimer = null;
let stockScanInFlight = false;

function startStockScanRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) {
    console.log("[RENDER] NOTICE: SCHEDULER_TOKEN not set; skipping autonomous stock scan runner.");
    return;
  }

  console.log("[RENDER] Spawning Autonomous Stock Scan Loop (every 5m during NSE hours)...");

  const runStockScan = async () => {
    if (shuttingDown || stockScanInFlight) return;
    stockScanInFlight = true;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cron/stock-scan`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        signal: AbortSignal.timeout(90000),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.skipped) {
          console.log(`[STOCK-SCAN:INFO] Skipped: ${data.reason ?? "market closed"}`);
        } else {
          console.log(`[STOCK-SCAN:OK] scanned=${data.stocksScanned ?? 0} available=${data.stocksAvailable ?? 0} topOpps=${data.topOpportunitiesCount ?? 0} duration=${data.durationMs ?? 0}ms`);
        }
      } else {
        console.warn(`[STOCK-SCAN:WARN] HTTP ${res.status}: ${data.error ?? "scan error"}`);
      }
    } catch (e) {
      if (!shuttingDown) {
        console.warn(`[STOCK-SCAN:ERROR] ${e.message}`);
      }
    } finally {
      stockScanInFlight = false;
    }
  };

  // Wait 45 seconds after Next.js starts listening before first stock scan so boot/login stay snappy
  setTimeout(() => {
    if (!shuttingDown) {
      void runStockScan();
      stockScanTimer = setInterval(() => {
        void runStockScan();
      }, 300_000); // every 5 minutes
    }
  }, 45_000);
}

// 4b. Daily EOD Swing-V1 Mode B Scanner (once per trading day at 15:40 IST)
let swingScanTimer = null;
let lastSwingScanIstDate = null;

function startSwingScanRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) return;

  console.log("[RENDER] Spawning Daily EOD Swing-V1 Mode B Scanner (15:40 IST)...");

  const checkAndRunSwingScan = async () => {
    if (shuttingDown) return;
    const istNow = new Date(Date.now() + 330 * 60_000);
    const day = istNow.getUTCDay();
    if (day === 0 || day === 6) return; // Skip Sat/Sun
    const istDate = istNow.toISOString().slice(0, 10);
    const hhmm = istNow.getUTCHours() * 100 + istNow.getUTCMinutes();
    if (hhmm < 1540 || lastSwingScanIstDate === istDate) return;

    lastSwingScanIstDate = istDate;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cron/swing-scan`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        signal: AbortSignal.timeout(120_000),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        console.log(`[SWING-SCAN:OK] status=${data.status} symbol=${data.pick?.symbol ?? "NONE"} alertSent=${data.alertSent}`);
      } else {
        console.warn(`[SWING-SCAN:WARN] HTTP ${res.status}: ${data.error ?? "scan error"}`);
      }
    } catch (e) {
      if (!shuttingDown) {
        console.warn(`[SWING-SCAN:ERROR] ${e.message}`);
      }
    }
  };

  swingScanTimer = setInterval(() => {
    void checkAndRunSwingScan();
  }, 60_000);
}

// 5. Public Keep-Alive Pinger (prevents Render Free container from idling/sleeping)
let keepAliveTimer = null;

function startKeepAlivePinger() {
  const externalUrl = process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!externalUrl) {
    console.log("[RENDER] NOTICE: APP_BASE_URL / RENDER_EXTERNAL_URL not set; skipping external keep-alive pinger.");
    return;
  }

  const pingUrl = `${externalUrl.replace(/\/+$/, "")}/api/health?probe=keepalive`;
  console.log(`[RENDER] Spawning Public Keep-Alive Pinger to ${pingUrl} (every 4m)...`);

  const runPing = async () => {
    if (shuttingDown) return;
    try {
      const res = await fetch(pingUrl, {
        method: "GET",
        signal: AbortSignal.timeout(30000),
      });
      if (res.ok) {
        console.log(`[KEEP-ALIVE:OK] Render container activity refreshed (${res.status})`);
      } else {
        console.warn(`[KEEP-ALIVE:WARN] HTTP ${res.status}`);
      }
    } catch (e) {
      if (!shuttingDown) {
        console.warn(`[KEEP-ALIVE:ERROR] ${e.message}`);
      }
    }
  };

  // Wait 40 seconds before first keep-alive ping
  setTimeout(() => {
    if (!shuttingDown) {
      void runPing();
      keepAliveTimer = setInterval(() => {
        void runPing();
      }, 240_000); // every 4 minutes (well within Render's 15m idle threshold)
    }
  }, 40_000);
}

// Graceful termination
// Stop starting work, let an in-flight paper cycle finish (its checkpoint is the cycle's last durable write), then stop
// the children and wait for them to exit. Both waits are bounded: the drain covers the checkpoint's own 25 s deadline.
const CYCLE_DRAIN_MS = 25_000;
const CHILD_EXIT_MS = 5_000;
const childExited = (child) => child.exitCode !== null || child.signalCode !== null;
const waitUntil = (ready, ms) =>
  new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const check = () => (ready() || Date.now() >= deadline ? resolve() : setTimeout(check, 250));
    check();
  });

const shutdown = async (sig, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (paperCycleTimer) clearInterval(paperCycleTimer);
  if (stockScanTimer) clearInterval(stockScanTimer);
  if (swingScanTimer) clearInterval(swingScanTimer);
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  if (longTermTimer) clearInterval(longTermTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (botRestartTimer) clearTimeout(botRestartTimer);
  console.log(`\n[RENDER] Received ${sig}, draining in-flight paper cycle (exitCode ${exitCode})...`);
  await waitUntil(() => !paperCycleInFlight, CYCLE_DRAIN_MS);
  console.log("[RENDER] Terminating child processes cleanly...");
  for (const [label, child] of children.entries()) {
    try {
      console.log(`[RENDER] Terminating ${label} (PID ${child.pid})...`);
      child.kill(sig);
    } catch {}
  }
  await waitUntil(() => [...children.values()].every(childExited), CHILD_EXIT_MS);
  cleanupLocks();
  process.exit(exitCode);
};

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));

// Global error handlers
process.on("uncaughtException", (err) => {
  process.stderr.write(`[SUPERVISOR:FATAL] Uncaught Exception: ${err?.stack || err}\n`);
  shutdown("SIGTERM", 1);
});

process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[SUPERVISOR:FATAL] Unhandled Rejection: ${reason?.stack || reason}\n`);
  shutdown("SIGTERM", 1);
});

// Launch processes
startNextServer();
// 4d. Weekly long-term recommendations scan: IST Monday 08:30-08:39, once per week (the route enforces the week).
// Separate from the 60-second PAPER_CYCLE loop; the route runs the scan in the background with a single-flight lock.
let longTermTimer = null;

function startLongTermWeeklyRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) return;

  const inWindow = () => {
    const ist = new Date(Date.now() + 330 * 60_000);
    const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return ist.getUTCDay() === 1 && minute >= 510 && minute < 520; // Monday 08:30-08:39 IST
  };

  longTermTimer = setInterval(async () => {
    if (shuttingDown || !inWindow()) return;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/long-term/scan`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      console.log(`[LONG-TERM] status=${data.status ?? res.status}`);
    } catch (e) {
      if (!shuttingDown) console.warn(`[LONG-TERM:ERROR] ${e.message}`);
    }
  }, 60_000);
}

// 4c. Daily Telegram heartbeat: a 09:10 IST Upstox token check and a 15:45 IST EOD summary, after the NSE close.
// Each slot is POSTed once per IST trading date (scripts/lib/heartbeatSchedule.mjs). The route still enforces its
// own windows, holidays and durable once-per-slot markers, so a restart cannot resend a slot.
let heartbeatTimer = null;
const heartbeatSent = new Set(); // "SLOT|YYYY-MM-DD" keys POSTed by this process

function startDailyHeartbeatRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) return;

  const tick = async () => {
    const due = shuttingDown ? null : dueHeartbeatSlot(Date.now(), heartbeatSent);
    if (!due) return;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cron/daily-heartbeat`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        signal: AbortSignal.timeout(30000),
      });
      recordHeartbeatSent(heartbeatSent, due);
      const data = await res.json().catch(() => ({}));
      console.log(`[HEARTBEAT] slot=${data.slot ?? "NONE"} sent=${data.sent ?? false} reason=${data.reason ?? "unknown"}`);
    } catch (e) {
      // Not recorded as sent: the next tick inside the window retries, and the window itself bounds the retries.
      if (!shuttingDown) console.warn(`[HEARTBEAT:ERROR] ${e.message}`);
    }
  };

  heartbeatTimer = setInterval(() => {
    void tick();
  }, 60_000);
}

// 4d. Monthly Top Mutual Fund Pick: one POST per weekday at 09:30 IST. The route sends once per IST month (days 1-7).
const monthlyPickSent = new Set(); // "SLOT|YYYY-MM-DD" keys POSTed by this process

function startMonthlyMfPickRunner() {
  const schedulerToken = process.env.SCHEDULER_TOKEN;
  if (!schedulerToken) return;
  setInterval(async () => {
    const due = shuttingDown ? null : dueMonthlyPick(Date.now(), monthlyPickSent);
    if (!due) return;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cron/monthly-mf-pick`, {
        method: "POST",
        headers: { "x-scheduler-token": schedulerToken },
        signal: AbortSignal.timeout(60000),
      });
      recordHeartbeatSent(monthlyPickSent, due);
      const data = await res.json().catch(() => ({}));
      console.log(`[MF-PICK] sent=${data.sent ?? false} reason=${data.reason ?? "unknown"}`);
    } catch (e) {
      if (!shuttingDown) console.warn(`[MF-PICK:ERROR] ${e.message}`);
    }
  }, 60_000);
}

startPaperCycleRunner();
startStockScanRunner();
startSwingScanRunner();
startDailyHeartbeatRunner();
startMonthlyMfPickRunner();
startLongTermWeeklyRunner();
startKeepAlivePinger();
startBotRunner();
