// Long-term persistence is isolated: its loaders and saves touch only the long_term_* tables, and no long-term module
// imports the paper ledger, paper validation or exec-v1 readiness code. A paper write or a readiness change can never
// come from a long-term save, and a long-term save can never change paper validation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const SERVICES = path.join(process.cwd(), "src/lib/services");
const read = (file: string) => fs.readFileSync(path.join(SERVICES, file), "utf8");

// The body of one exported function: from its declaration to the next top-level export.
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = source.indexOf("\nexport ", start + 1);
  return source.slice(start, next < 0 ? undefined : next);
}

describe("long-term persistence isolation", () => {
  const LONG_TERM_LOADERS = [
    "loadLongTermSnapshot",
    "saveLongTermSnapshot",
    "loadLongTermSavedHoldings",
    "saveLongTermSavedHoldings",
  ];

  for (const name of LONG_TERM_LOADERS) {
    it(`${name} reads and writes only long-term tables`, () => {
      const body = functionBody(read("supabasePersistence.ts"), name);
      assert.match(body, /long_term_(state|saved_state)/, `${name} names its own table`);
      assert.doesNotMatch(body, /paper_/, `${name} must not touch any paper table`);
    });
  }

  it("the long-term modules import no paper, validation or readiness code", () => {
    const FORBIDDEN = /paperEngine|paperOpportunity|paperStore|paperLedger|paperValidation|paperTradingHardening|paperCycle|strategyReadiness|readinessPopulation|sessionEvidence|comparison/;
    for (const file of ["longTermEvaluator.ts", "longTermTargets.ts", "longTermScanner.ts", "longTermSavedStore.ts", "longTermProduction.ts"]) {
      const imports = read(file).split("\n").filter((line) => /^import\b|^\} from |from "/.test(line));
      for (const line of imports) assert.doesNotMatch(line, FORBIDDEN, `${file}: ${line.trim()}`);
    }
  });
});
