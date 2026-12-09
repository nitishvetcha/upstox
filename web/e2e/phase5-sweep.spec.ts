// Phase 5 visual and runtime sweep: each core page at desktop and mobile size, signed in with this run's test PIN.
// Fails on a runtime error, a console error, a leaked "undefined" or "[object Object]", a page wider than the screen on
// mobile, or a missing landmark. Screenshots go to E2E_SCREENSHOT_DIR (default .test-data/e2e-screenshots).
import { test, expect, type Page } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

const PIN = process.env.E2E_PIN ?? "";
const SHOTS = process.env.E2E_SCREENSHOT_DIR ?? path.join(".test-data", "e2e-screenshots");

// Each page must show its own landmark text. Data-dependent figures are not asserted: the mock feed decides them.
const PAGES: { route: string; landmark: RegExp }[] = [
  { route: "/", landmark: /On-demand checks/ },
  { route: "/opportunities", landmark: /All Active|Stock Recommendations/ },
  { route: "/mutual-funds", landmark: /Mutual Fund|Monthly/i },
  { route: "/long-term", landmark: /Long-Term Stock Calculator/ },
  { route: "/paper-trading", landmark: /Exec-V1 breaker|Lab breaker/ },
  { route: "/readiness", landmark: /Strategy Readiness/ },
];

const VIEWPORTS = [
  { name: "desktop", size: { width: 1440, height: 900 } },
  { name: "mobile", size: { width: 390, height: 844 } },
];

async function signIn(page: Page) {
  // The page gate sets a session cookie on this context; later navigations in the same context carry it.
  const res = await page.context().request.post("/api/auth/login", {
    data: { pin: PIN },
    headers: { "content-type": "application/json" },
  });
  expect(res.status(), "sign-in with the run's test PIN").toBe(200);
}

test.describe.configure({ mode: "serial" });

for (const vp of VIEWPORTS) {
  for (const target of PAGES) {
    test(`${target.route} renders cleanly on ${vp.name}`, async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize(vp.size);
      await signIn(page);

      const errors: string[] = [];
      // Server errors on the long-term API are the store reporting itself unavailable (no DATABASE_URL in this run). They
      // are allowed and listed; any other 5xx, and any other console error, fails the sweep.
      const serverErrors: string[] = [];
      page.on("response", (res) => {
        if (res.status() >= 500) serverErrors.push(`${res.status()} ${new URL(res.url()).pathname}`);
      });
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        if (/Failed to load resource: the server responded with a status of 503/.test(msg.text())) return; // listed via serverErrors
        errors.push(`console: ${msg.text()}`);
      });

      const response = await page.goto(target.route, { waitUntil: "domcontentloaded", timeout: 120_000 });
      expect(response?.status(), `${target.route} status`).toBeLessThan(500);
      await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => undefined);

      const body = (await page.locator("body").textContent()) ?? "";
      await expect(page.locator("body"), "landmark").toContainText(target.landmark, { timeout: 30_000 });
      expect(body, "leaked placeholder").not.toContain("[object Object]");
      expect(body, "leaked undefined").not.toMatch(/:\s*undefined\b/);
      expect(body, "no application error").not.toContain("Application error");

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (vp.name === "mobile") expect(overflow, "no horizontal scroll on a phone").toBeLessThanOrEqual(1);

      fs.mkdirSync(SHOTS, { recursive: true });
      const file = path.join(SHOTS, `${target.route === "/" ? "home" : target.route.slice(1).replace(/\//g, "-")}-${vp.name}.png`);
      await page.screenshot({ path: file, fullPage: true });

      const unexpected = serverErrors.filter((line) => !line.includes("/api/long-term/"));
      expect(unexpected, "server errors outside the long-term store").toEqual([]);
      test.info().annotations.push({ type: "allowed-503", description: `${serverErrors.length} long-term store responses (${[...new Set(serverErrors)].join(", ")})` });
      expect(errors, "runtime and console errors").toEqual([]);
    });
  }
}
