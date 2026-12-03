import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { POST } from "./route.ts";
import { resetPinMemoryForTests } from "../../../../lib/operatorPin.ts";

let dir: string;
let pinFile: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["NODE_ENV", "OPERATOR_PIN_FILE", "OPERATOR_PIN", "OPERATOR_SESSION_FILE", "DATABASE_URL"];

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "login-route-"));
  pinFile = path.join(dir, "operator-pin.json");
  process.env.OPERATOR_PIN_FILE = pinFile;
  process.env.OPERATOR_SESSION_FILE = path.join(dir, "sessions.json");
  delete process.env.OPERATOR_PIN;
  delete process.env.DATABASE_URL; // no durable store in unit tests: restore is a no-op
  resetPinMemoryForTests();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetPinMemoryForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function login(pin: string): Request {
  return new Request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.0.${Math.floor(Math.random() * 250)}.1` },
    body: JSON.stringify({ pin }),
  });
}

describe("POST /api/auth/login on a fresh production server", () => {
  it("refuses a browser-set first PIN with 403 and writes no PIN file", async () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    const res = await POST(login("654321"));
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /OPERATOR_PIN/);
    assert.equal(fs.existsSync(pinFile), false, "no PIN is written when setup is refused");
    assert.equal(res.headers.get("set-cookie"), null, "no session is issued");
  });

  it("accepts the PIN from OPERATOR_PIN when it is configured", async () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    process.env.OPERATOR_PIN = "654321";
    const res = await POST(login("654321"));
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("set-cookie")?.includes("op_session="));
  });

  it("still allows browser setup outside production", async () => {
    (process.env as Record<string, string>).NODE_ENV = "development";
    const res = await POST(login("112233"));
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(pinFile), true);
  });
});
