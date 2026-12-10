// NSE quarterly results and shareholding pattern for the liquid universe. Session first: a homepage visit sets the cookies
// NSE's API calls need. If the homepage refuses the session, nothing else is tried and every symbol is recorded as BLOCKED.
// When it works, raw payloads are saved for review under .research-data/nse-fundamentals-raw/.
//
// Not built yet: turning these payloads into quarterly-fundamentals.json. That needs a real payload to read the field names from,
// which this host has not yet returned. lib/dataFeeds/nseFundamentals.ts does the ratio math once the figures are extracted.
// Nothing here writes quarterly-fundamentals.json, so longTermQuarterly keeps serving "unavailable" until that is built.
//
// Run from web/: node --import tsx scripts/data/fetch-nse-fundamentals.ts
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const RES = path.join(process.cwd(), ".research-data");
const RAW_DIR = path.join(RES, "nse-fundamentals-raw");
const MANIFEST = path.join(RES, "nse-fundamentals-manifest.json");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HOME = "https://www.nseindia.com/";
// Endpoint shapes are not verified against a live response; see the header.
const RESULTS = (sym: string) => `https://www.nseindia.com/api/results-comparison?symbol=${encodeURIComponent(sym)}`;
const SHAREHOLDING = (sym: string) =>
  `https://www.nseindia.com/api/corporate-share-holdings-master?index=equities&symbol=${encodeURIComponent(sym)}`;

interface Fetched { status: number; body: string }

// curl with a shared cookie jar. Returns the HTTP status and body; status 0 means no response at all.
function curl(url: string, jar: string, extra: string[] = []): Fetched {
  const out = execFileSync("curl", ["-s", "-m", "40", "-c", jar, "-b", jar, "-A", UA, ...extra, "-w", "\n%{http_code}", url], { maxBuffer: 20 * 1024 * 1024 }).toString();
  const cut = out.lastIndexOf("\n");
  return { status: Number(out.slice(cut + 1)) || 0, body: out.slice(0, cut) };
}

function openSession(jar: string): number {
  let status = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    status = curl(HOME, jar, ["-H", "Accept: text/html,application/xhtml+xml,*/*"]).status;
    if (status === 200) break;
    execFileSync("sleep", [String(5 * attempt)]);
  }
  return status;
}

function main() {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const jar = path.join(os.tmpdir(), `nse-fundamentals-${process.pid}.cookies`);
  const homeStatus = openSession(jar);
  const symbols: Record<string, { results: string; shareholding: string }> = {};
  const checkedAt = new Date().toISOString();

  if (homeStatus !== 200) {
    for (const c of ALL_LIQUID_CONSTITUENTS) symbols[c.symbol] = { results: `BLOCKED_HTTP_${homeStatus}`, shareholding: `BLOCKED_HTTP_${homeStatus}` };
    fs.writeFileSync(MANIFEST, JSON.stringify({ checkedAt, homepageStatus: homeStatus, symbols }, null, 1));
    console.log(`NSE homepage returned HTTP ${homeStatus}; no API calls were made. ${Object.keys(symbols).length} symbols recorded as BLOCKED.`);
    fs.rmSync(jar, { force: true });
    return;
  }

  const api = ["-H", "Accept: application/json, text/plain, */*", "-H", "Referer: https://www.nseindia.com/"];
  for (const c of ALL_LIQUID_CONSTITUENTS) {
    execFileSync("sleep", ["1"]); // one request at a time, a second apart
    const results = curl(RESULTS(c.symbol), jar, api);
    execFileSync("sleep", ["1"]);
    const holding = curl(SHAREHOLDING(c.symbol), jar, api);
    for (const [kind, r] of [["results", results], ["shareholding", holding]] as const) {
      if (r.status === 200) fs.writeFileSync(path.join(RAW_DIR, `${c.symbol}.${kind}.json`), r.body);
    }
    symbols[c.symbol] = { results: `HTTP_${results.status}`, shareholding: `HTTP_${holding.status}` };
  }
  fs.writeFileSync(MANIFEST, JSON.stringify({ checkedAt, homepageStatus: homeStatus, symbols }, null, 1));
  const ok = Object.values(symbols).filter((s) => s.results === "HTTP_200" && s.shareholding === "HTTP_200").length;
  console.log(`raw payloads saved for ${ok} of ${Object.keys(symbols).length} liquid symbols; quarterly-fundamentals.json not written (extraction not built)`);
  fs.rmSync(jar, { force: true });
}

main();
