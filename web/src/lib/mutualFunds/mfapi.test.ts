// The upstream client: TTL caching, failures are never cached, input checks, and the response parsers. No network: the fetch is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCode, createMfClient, MfInputError, NAV_TTL_MS, normaliseQuery, parseHistory, parseSearch, SEARCH_TTL_MS } from "./mfapi.ts";

function fakeClient(now: { t: number }, reply: (url: string) => unknown) {
  const calls: string[] = [];
  const client = createMfClient({ fetch: async (url) => { calls.push(url); return reply(url); }, now: () => now.t }, new Map());
  return { client, calls };
}

const navBody = {
  meta: { scheme_name: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth", scheme_category: "Equity Scheme - Flexi Cap Fund" },
  data: [{ date: "04-12-2026", nav: "96.35960" }, { date: "03-12-2026", nav: "96.15250" }],
};

test("History is cached for six hours: a second call inside the TTL does not reach the network", async () => {
  const now = { t: 1_000 };
  const { client, calls } = fakeClient(now, () => navBody);
  await client.history(122639);
  now.t += NAV_TTL_MS - 1;
  const again = await client.history(122639);
  assert.equal(calls.length, 1);
  assert.equal(again.series.length, 2);
});

test("History refetches once the six-hour TTL has passed", async () => {
  const now = { t: 1_000 };
  const { client, calls } = fakeClient(now, () => navBody);
  await client.history(122639);
  now.t += NAV_TTL_MS + 1;
  await client.history(122639);
  assert.equal(calls.length, 2);
});

test("Search is cached for 24 hours, and the query is normalised before the cache key and the request", async () => {
  const now = { t: 1_000 };
  const { client, calls } = fakeClient(now, () => [{ schemeCode: 122639, schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth" }]);
  await client.search("  Parag   Parikh ");
  now.t += SEARCH_TTL_MS - 1;
  await client.search("parag parikh");
  assert.equal(calls.length, 1); // both spellings normalise to one cache key
  assert.match(calls[0]!, /q=Parag%20Parikh/);
});

test("A failed request is not cached: the next call tries again", async () => {
  let fail = true;
  const now = { t: 1_000 };
  const client = createMfClient({ fetch: async () => { if (fail) throw new Error("upstream down"); return navBody; }, now: () => now.t }, new Map());
  await assert.rejects(client.history(122639), /upstream down/);
  fail = false;
  const ok = await client.history(122639);
  assert.equal(ok.series.length, 2);
});

test("Query: trimmed, collapsed, and 3 to 80 characters", () => {
  assert.equal(normaliseQuery("  nifty   50 "), "nifty 50");
  assert.throws(() => normaliseQuery("ab"), MfInputError);
  assert.throws(() => normaliseQuery("x".repeat(81)), MfInputError);
});

test("Scheme code must be a whole positive number", () => {
  assert.equal(checkCode(122639), 122639);
  assert.throws(() => checkCode(0), MfInputError);
  assert.throws(() => checkCode(1.5), MfInputError);
  assert.throws(() => checkCode(Number.NaN), MfInputError);
});

test("History parser: NAV rows are converted, and the scheme name and category are kept", () => {
  const h = parseHistory(navBody, 122639);
  assert.equal(h.meta.scheme_name, "Parag Parikh Flexi Cap Fund - Direct Plan - Growth");
  assert.equal(h.meta.scheme_category, "Equity Scheme - Flexi Cap Fund");
  assert.deepEqual(h.series[0], { date: "2026-12-03", nav: 96.1525 });
  assert.throws(() => parseHistory({ nope: true }, 1), /unexpected/);
});

test("Search parser: keeps well-formed hits and drops the rest", () => {
  assert.deepEqual(parseSearch([{ schemeCode: 1, schemeName: "A" }, { schemeCode: "x" }]), [{ schemeCode: 1, schemeName: "A" }]);
  assert.throws(() => parseSearch({}), /unexpected/);
});
