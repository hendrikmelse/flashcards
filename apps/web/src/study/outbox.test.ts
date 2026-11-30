import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { answerRefused, ReviewOutbox } from "./outbox";

type Item = { clientReviewId: string };
const item = (id: string): Item => ({ clientReviewId: id });

/** A send that is held until the test settles it, so each request can be seen in flight. */
function manualSend() {
  const sent: string[] = [];
  const open: { id: string; ok: () => void; fail: (e?: unknown) => void }[] = [];
  const send = (i: Item) =>
    new Promise<void>((resolve, reject) => {
      sent.push(i.clientReviewId);
      open.push({ id: i.clientReviewId, ok: resolve, fail: (e = new Error("down")) => reject(e) });
    });
  return { sent, open, send };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
/** Lets the promises settle, and moves the clock on by `ms`. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("ReviewOutbox", () => {
  it("sends one answer at a time, in the order given", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    box.add(item("b"));
    expect(m.sent).toEqual(["a"]);
    expect(box.getSnapshot()).toEqual({ pending: 2, trouble: false, dropped: 0 });
    m.open[0]!.ok();
    await tick();
    expect(m.sent).toEqual(["a", "b"]);
    m.open[1]!.ok();
    await tick();
    expect(box.getSnapshot()).toEqual({ pending: 0, trouble: false, dropped: 0 });
  });

  it("sends an answer that failed again by itself after a pause, with the ones behind it waiting", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    box.add(item("b"));
    m.open[0]!.fail();
    await tick();
    expect(m.sent).toEqual(["a"]); // b waits behind a
    await tick(999);
    expect(m.sent).toEqual(["a"]);
    await tick(1);
    expect(m.sent).toEqual(["a", "a"]); // the same id again, after a second
    m.open[1]!.ok();
    await tick();
    expect(m.sent).toEqual(["a", "a", "b"]);
  });

  it("pauses longer after each failure, up to 15 seconds", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    for (const pause of [1000, 2000, 5000, 15000, 15000]) {
      m.open[m.open.length - 1]!.fail();
      await tick(pause - 1);
      const before = m.sent.length;
      await tick(1);
      expect(m.sent.length).toBe(before + 1);
    }
  });

  it("tries again at once on retry()", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    m.open[0]!.fail();
    await tick();
    box.retry();
    expect(m.sent).toEqual(["a", "a"]);
    m.open[1]!.ok();
    await tick();
    expect(box.getSnapshot().pending).toBe(0);
    await tick(20000);
    expect(m.sent).toEqual(["a", "a"]); // the pause that was running is gone
  });

  it("sends again at once after a failure if retry() was called while the attempt was on its way", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    box.retry(); // e.g. the user signed in again while this attempt was out
    expect(m.sent).toEqual(["a"]); // it does not start a second one beside it
    m.open[0]!.fail();
    await tick();
    expect(m.sent).toEqual(["a", "a"]); // no pause
    m.open[1]!.fail();
    await tick(1999);
    expect(m.sent).toEqual(["a", "a"]); // the request was only for the one attempt: the pause is back
    await tick(1);
    expect(m.sent).toEqual(["a", "a", "a"]);
  });

  it("only reports trouble after three attempts in a row have failed, and not once it works", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    m.open[0]!.fail();
    await tick(1000);
    m.open[1]!.fail();
    await tick(2000);
    expect(box.getSnapshot()).toMatchObject({ pending: 1, trouble: false });
    m.open[2]!.fail();
    await tick();
    expect(box.getSnapshot()).toMatchObject({ pending: 1, trouble: true });
    box.retry();
    m.open[3]!.ok();
    await tick();
    expect(box.getSnapshot()).toEqual({ pending: 0, trouble: false, dropped: 0 });
  });

  it("drops an answer the server refuses for good, and sends the next", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    box.add(item("a"));
    box.add(item("b"));
    m.open[0]!.fail(new ApiError(404, "Card not found"));
    await tick();
    expect(m.sent).toEqual(["a", "b"]);
    expect(box.getSnapshot()).toEqual({ pending: 1, trouble: false, dropped: 1 });
    m.open[1]!.ok();
    await tick();
    expect(box.getSnapshot()).toEqual({ pending: 0, trouble: false, dropped: 1 });
  });
  it("notifies subscribers with a new snapshot on every change", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    let calls = 0;
    const stop = box.subscribe(() => calls++);
    const before = box.getSnapshot();
    box.add(item("a"));
    expect(calls).toBeGreaterThan(0);
    expect(box.getSnapshot()).not.toBe(before);
    stop();
    const seen = calls;
    m.open[0]!.ok();
    await tick();
    expect(calls).toBe(seen);
  });

  it("drained() waits for everything given so far", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    let result: boolean | undefined;
    box.add(item("a"));
    void box.drained().then((r) => (result = r));
    m.open[0]!.fail();
    await tick(1000);
    expect(result).toBeUndefined(); // still trying
    m.open[1]!.ok();
    await tick();
    expect(result).toBe(true);
    await expect(box.drained()).resolves.toBe(true); // nothing left: at once
  });

  it("drained() gives up waiting, with false, once there is trouble", async () => {
    const m = manualSend();
    const box = new ReviewOutbox(m.send);
    let result: boolean | undefined;
    box.add(item("a"));
    void box.drained().then((r) => (result = r));
    m.open[0]!.fail();
    await tick(1000);
    m.open[1]!.fail();
    await tick(2000);
    expect(result).toBeUndefined();
    m.open[2]!.fail();
    await tick();
    expect(result).toBe(false);
    await expect(box.drained()).resolves.toBe(false); // and keeps saying so while it lasts
  });

  describe("answerRefused", () => {
    it("is only true for the server saying no to this answer", () => {
      for (const status of [400, 404, 409]) expect(answerRefused(new ApiError(status, "no"))).toBe(true);
      // Signed out, a slow request or too many of them may pass; the rest is the server's own trouble.
      for (const status of [401, 408, 429, 500, 502, 503]) expect(answerRefused(new ApiError(status, "no"))).toBe(false);
      expect(answerRefused(new TypeError("Failed to fetch"))).toBe(false);
    });
  });

  describe("takeBack", () => {
    const asked = () => {
      const calls: string[] = [];
      return { calls, ask: (id: string, fail = false) => () => { calls.push(id); return fail ? Promise.reject(new Error("down")) : Promise.resolve(); } };
    };

    it("drops an answer that has not been sent, without asking the server", async () => {
      const m = manualSend();
      const box = new ReviewOutbox(m.send);
      const server = asked();
      box.add(item("a"));
      box.add(item("b"));
      await box.takeBack("b", server.ask("b"));
      m.open[0]!.ok();
      await tick();
      expect(server.calls).toEqual([]);
      expect(m.sent).toEqual(["a"]);
      expect(box.getSnapshot().pending).toBe(0);
    });

    it("waits for an answer on its way, and asks the server when that worked", async () => {
      const m = manualSend();
      const box = new ReviewOutbox(m.send);
      const server = asked();
      box.add(item("a"));
      const result = box.takeBack("a", server.ask("a"));
      await tick();
      expect(server.calls).toEqual([]); // not yet: it may still fail
      m.open[0]!.ok();
      await result;
      expect(server.calls).toEqual(["a"]);
    });

    it("asks the server about an answer on its way that failed, since the server may have it", async () => {
      const m = manualSend();
      const box = new ReviewOutbox(m.send);
      const server = asked();
      box.add(item("a"));
      box.add(item("b"));
      const result = box.takeBack("a", server.ask("a"));
      m.open[0]!.fail();
      await result;
      expect(server.calls).toEqual(["a"]);
      expect(m.sent).toEqual(["a", "b"]); // b goes on
      await tick(20000);
      expect(m.sent).toEqual(["a", "b"]); // and a is not sent again: it is gone
    });

    it("keeps new attempts from overtaking the undo of an answer that failed before", async () => {
      const m = manualSend();
      const box = new ReviewOutbox(m.send);
      box.add(item("a"));
      m.open[0]!.fail();
      await tick(); // a waits for its next attempt
      let answer!: () => void;
      const result = box.takeBack("a", () => new Promise<void>((resolve) => (answer = resolve)));
      await tick(20000); // the undo is not answered yet, and the pause is long over
      expect(m.sent).toEqual(["a"]);
      answer();
      await result;
      expect(box.getSnapshot().pending).toBe(0);
    });

    it("puts an answer back, and throws, when the server cannot be asked", async () => {
      const m = manualSend();
      const box = new ReviewOutbox(m.send);
      const server = asked();
      box.add(item("a"));
      m.open[0]!.fail();
      await tick();
      await expect(box.takeBack("a", server.ask("a", true))).rejects.toThrow("down");
      expect(box.getSnapshot().pending).toBe(1);
      await tick(1000);
      expect(m.sent).toEqual(["a", "a"]); // it is sent again, as it would have been
    });

    it("asks the server about an answer that was sent long ago", async () => {
      const box = new ReviewOutbox(async () => undefined);
      const server = asked();
      box.add(item("a"));
      await tick();
      await box.takeBack("a", server.ask("a"));
      expect(server.calls).toEqual(["a"]);
    });
  });
});
