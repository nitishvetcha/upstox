import { describe, it, beforeEach, afterEach, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { durableIo, fetchById, mirrorById, unionById, type DurableIo } from "./durableState.ts";

type Row = { id: string; v: number };

function fakeIo(initial: Record<string, unknown> | "unreadable") {
  const state = { rows: initial === "unreadable" ? null : { ...initial }, saves: [] as { name: string; value: unknown }[] };
  const io: DurableIo = {
    enabled: () => true,
    load: async (name) => (state.rows === null ? { ok: false } : { ok: true, value: state.rows[name] ?? null }),
    save: async (name, value) => {
      state.saves.push({ name, value });
      if (state.rows) state.rows[name] = value;
      return true;
    },
  };
  return { io, state };
}

describe("union merge", () => {
  it("keeps remote-only ids, local wins on a conflict, and drops explicit removals", () => {
    const merged = unionById<Row>([{ id: "a", v: 2 }], [{ id: "a", v: 1 }, { id: "b", v: 1 }, { id: "gone", v: 1 }], ["gone"]);
    assert.deepEqual(merged.sort((x, y) => x.id.localeCompare(y.id)), [{ id: "a", v: 2 }, { id: "b", v: 1 }]);
  });
});

describe("mirror is fail-closed", () => {
  it("writes the union when the remote copy is readable", async () => {
    const { io, state } = fakeIo({ picks: [{ id: "remote", v: 1 }] });
    assert.equal(await mirrorById<Row>("picks", [{ id: "local", v: 2 }], [], io), true);
    assert.deepEqual((state.rows!.picks as Row[]).map((r) => r.id).sort(), ["local", "remote"]);
  });

  it("writes nothing when the remote copy cannot be read", async () => {
    const { io, state } = fakeIo("unreadable");
    assert.equal(await mirrorById<Row>("picks", [{ id: "local", v: 2 }], [], io), false);
    assert.equal(state.saves.length, 0);
  });

  it("reads back the durable copy on a cold start, and reports an unreadable store as null", async () => {
    const ok = fakeIo({ picks: [{ id: "remote", v: 1 }] });
    assert.deepEqual((await fetchById<Row>("picks", [], ok.io))?.map((r) => r.id), ["remote"]);
    const bad = fakeIo("unreadable");
    assert.equal(await fetchById<Row>("picks", [], bad.io), null);
  });

  it("is a no-op when the database is not configured", async () => {
    const off: DurableIo = { enabled: () => false, load: async () => ({ ok: false }), save: async () => false };
    assert.equal(await mirrorById<Row>("picks", [{ id: "x", v: 1 }], [], off), false);
  });
});

describe("Upstox token cold start", () => {
  let dir: string;
  let saved: { enabled: typeof durableIo.enabled; load: typeof durableIo.load; save: typeof durableIo.save };
  const token = (over: Record<string, unknown> = {}) => ({
    provider: "upstox", accessToken: "SYNTHETIC-TOKEN", userId: null, userName: null,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), invalidatedAt: null, ...over,
  });
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-token-")); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    saved = { enabled: durableIo.enabled, load: durableIo.load, save: durableIo.save };
    delete process.env.UPSTOX_ANALYTICS_TOKEN;
  });
  afterEach(() => {
    Object.assign(durableIo, saved);
  });

  it("restores a missing local token file from durable state, then reports it configured", async () => {
    const file = path.join(dir, "cold", "upstox-token.json");
    Object.assign(durableIo, fakeIo({ upstox_token: token() }).io);
    const { tokenStatus } = await import("./upstoxAuth.ts");
    const r = await tokenStatus(new Date(), file);
    assert.equal(r.status, "CONFIGURED_UNVERIFIED");
    assert.ok(fs.existsSync(file), "the local file is rebuilt from the durable copy");
  });

  it("with no durable token, a missing local file stays MISSING and nothing is written", async () => {
    const file = path.join(dir, "none", "upstox-token.json");
    Object.assign(durableIo, fakeIo({}).io);
    const { tokenStatus } = await import("./upstoxAuth.ts");
    assert.equal((await tokenStatus(new Date(), file)).status, "MISSING");
    assert.equal(fs.existsSync(file), false);
  });

  it("when the durable store is unreadable, the token is MISSING rather than guessed", async () => {
    const file = path.join(dir, "down", "upstox-token.json");
    Object.assign(durableIo, fakeIo("unreadable").io);
    const { tokenStatus } = await import("./upstoxAuth.ts");
    assert.equal((await tokenStatus(new Date(), file)).status, "MISSING");
    assert.equal(fs.existsSync(file), false);
  });

  it("a cleared token is not restored on the next cold start", async () => {
    const file = path.join(dir, "cleared", "upstox-token.json");
    const fake = fakeIo({ upstox_token: null });
    Object.assign(durableIo, fake.io);
    const { tokenStatus } = await import("./upstoxAuth.ts");
    assert.equal((await tokenStatus(new Date(), file)).status, "MISSING");
  });
});
