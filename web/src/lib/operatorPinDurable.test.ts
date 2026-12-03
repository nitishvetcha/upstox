import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { browserSetupAllowed, checkPinSerialized, resetPinMemoryForTests, setupPin, MAX_FAILURES } from "./operatorPin.ts";
import { mirrorPinRecord, restorePinFromDurable, OPERATOR_PIN_DURABLE } from "./operatorPinDurable.ts";
import type { DurableIo } from "./services/durableState.ts";

let dir: string;
let file: string;
const priorFile = process.env.OPERATOR_PIN_FILE;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pin-durable-"));
  file = path.join(dir, "operator-pin.json");
  process.env.OPERATOR_PIN_FILE = file;
  resetPinMemoryForTests();
});

afterEach(() => {
  if (priorFile === undefined) delete process.env.OPERATOR_PIN_FILE;
  else process.env.OPERATOR_PIN_FILE = priorFile;
  resetPinMemoryForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeIo(remote: { ok: boolean; value?: unknown }, enabled = true): DurableIo & { saved: Array<{ name: string; value: unknown }> } {
  const saved: Array<{ name: string; value: unknown }> = [];
  return {
    saved,
    enabled: () => enabled,
    load: async () => (remote.ok ? { ok: true, value: remote.value ?? null } : { ok: false }),
    save: async (name, value) => { saved.push({ name, value }); return true; },
  };
}

describe("browser PIN setup in production", () => {
  it("is refused in production and allowed in development", () => {
    assert.equal(browserSetupAllowed({ NODE_ENV: "production" } as NodeJS.ProcessEnv), false);
    assert.equal(browserSetupAllowed({ NODE_ENV: "development" } as NodeJS.ProcessEnv), true);
  });
});

describe("durable PIN restore", () => {
  it("restores the PIN record on a cold start, so the saved PIN still signs in", async () => {
    setupPin("246810", file);
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.rmSync(file);
    resetPinMemoryForTests();

    const io = fakeIo({ ok: true, value: record });
    assert.equal(await restorePinFromDurable(io), true);
    assert.equal((await checkPinSerialized("246810", Date.now(), file)).ok, true);
  });

  it("changes nothing when the durable copy cannot be read", async () => {
    const io = fakeIo({ ok: false });
    assert.equal(await restorePinFromDurable(io), false);
    assert.equal(fs.existsSync(file), false);
  });

  it("ignores a malformed durable record", async () => {
    const io = fakeIo({ ok: true, value: { v: 2, salt: 1 } });
    assert.equal(await restorePinFromDurable(io), false);
    assert.equal(fs.existsSync(file), false);
  });

  it("mirrors the PIN record to the durable store on setup", async () => {
    setupPin("135790", file);
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    const io = fakeIo({ ok: true });
    assert.equal(await mirrorPinRecord(rec, io), true);
    assert.equal(io.saved[0]!.name, OPERATOR_PIN_DURABLE);
    const saved = io.saved[0]!.value as Record<string, unknown>;
    assert.equal(saved.hash, rec.hash);
    assert.equal(saved.failures, 0, "failure counter is not mirrored");
  });
});

describe("serialized PIN checks", () => {
  it("lock out after the failure limit even when attempts arrive concurrently", async () => {
    setupPin("123456", file);
    const attempts = Array.from({ length: 8 }, () => checkPinSerialized("000000", Date.now(), file));
    const results = await Promise.all(attempts);
    const wrong = results.filter((r) => !r.ok && r.reason === "WRONG_PIN").length;
    const locked = results.filter((r) => !r.ok && r.reason === "LOCKED").length;
    assert.equal(wrong, MAX_FAILURES - 1, "exactly the attempts before the limit are plain wrong-PIN results");
    assert.equal(locked, 8 - (MAX_FAILURES - 1), "every attempt from the limit onward is locked");
    assert.equal((await checkPinSerialized("123456", Date.now(), file)).ok, false, "the correct PIN is refused while locked");
  });
});
