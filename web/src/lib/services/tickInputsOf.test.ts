import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tickInputsOf } from "./upstoxStreamClient.ts";
import type { NormalisedFeed } from "../liveEvidence/wsDecoder.ts";

const feed = (over: Partial<NormalisedFeed>) =>
  ({ instrumentKey: "NSE_FO|1", ltp: 100, ltt: 1_700_000_000_000, bids: [], asks: [], vtt: null, oi: null, iv: null, greeks: null, feedKind: "marketFF", ...over }) as unknown as NormalisedFeed;

describe("tickInputsOf: feed frame to quote input", () => {
  it("carries the frame's currentTs to every tick as feedTs, with the best bid and ask", () => {
    const [input] = tickInputsOf({
      currentTs: 1_700_000_123_456,
      feeds: [feed({ bids: [{ price: 99, quantity: 10 }], asks: [{ price: 101, quantity: 5 }] })],
    });
    assert.equal(input!.feedTs, 1_700_000_123_456);
    assert.equal(input!.bid, 99);
    assert.equal(input!.ask, 101);
  });

  it("passes feedTs null when the frame has no currentTs, so the depth gate rejects the book", () => {
    const [input] = tickInputsOf({ currentTs: null, feeds: [feed({ bids: [{ price: 99, quantity: 1 }], asks: [{ price: 101, quantity: 1 }] })] });
    assert.equal(input!.feedTs, null);
  });

  it("never invents an exchange time: a feed with no ltt passes no ltt, so the quote manager stores 0", () => {
    const [input] = tickInputsOf({ currentTs: 1, feeds: [feed({ ltt: null })] });
    assert.equal(input!.ltt, undefined);
  });

  it("skips feeds without a last price, and does not invent a book for them", () => {
    const inputs = tickInputsOf({ currentTs: 1, feeds: [feed({ ltp: null }), feed({ instrumentKey: "NSE_FO|2" })] });
    assert.deepEqual(inputs.map((i) => i.instrumentKey), ["NSE_FO|2"]);
    assert.equal(inputs[0]!.bid, null);
  });
});
