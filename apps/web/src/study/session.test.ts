import type { StudyCardView } from "@flashcards/shared";
import { describe, expect, it } from "vitest";
import { BACKLOG_LIMIT } from "@flashcards/shared";
import {
  againPosition,
  initialState,
  phaseOf,
  reducer,
  remaining,
  wantsNewCards,
  type Action,
  type SessionState,
} from "./session";

const card = (id: string): StudyCardView => ({
  id,
  conceptId: `c-${id}`,
  fromLanguage: "en",
  toLanguage: "nl",
  state: "new",
  dueAt: "2026-01-01T00:00:00.000Z",
  front: [],
  back: [],
  sentences: { front: [], back: [] },
});

const run = (actions: Action[], from: SessionState = initialState) => actions.reduce(reducer, from);

const answer = (rating: "again" | "hard" | "good" | "easy", random = 0.5): Action => ({
  type: "answered",
  rating,
  random,
});

const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => card(`c${from + i}`));
const review = (id: string): StudyCardView => ({ ...card(id), state: "review" });
const reviews = (n: number, from = 1) => Array.from({ length: n }, (_, i) => review(`r${from + i}`));

// A session's cards arriving: the due ones, then the new ones (with how many more the server has).
const fetched = (cards: StudyCardView[], extra: { newCards?: StudyCardView[]; newMore?: number; random?: number } = {}): Action => ({
  type: "fetched",
  cards,
  newCards: extra.newCards ?? [],
  newMore: extra.newMore ?? 0,
  ...(extra.random !== undefined ? { random: extra.random } : {}),
});

describe("session reducer", () => {
  it("starts in the loading phase", () => {
    expect(phaseOf(initialState)).toBe("loading");
  });

  it("takes cards from the fetched batch in order", () => {
    const s = run([fetched([card("a"), card("b")]), { type: "pick" }]);
    expect(s.current?.id).toBe("a");
    expect(s.queue.map((c) => c.id)).toEqual(["b"]);
    expect(phaseOf(s)).toBe("card");
    expect(remaining(s)).toBe(2);
  });

  it("does not replace the current card when picking again", () => {
    const s = run([fetched([card("a"), card("b")]), { type: "pick" }, { type: "pick" }]);
    expect(s.current?.id).toBe("a");
  });

  it("reveals only once a card is showing", () => {
    expect(run([{ type: "reveal" }]).revealed).toBe(false);
    const s = run([fetched([card("a")]), { type: "pick" }, { type: "reveal" }]);
    expect(s.revealed).toBe(true);
  });

  it("counts answers and finishes cards that graduate to review", () => {
    const s = run([fetched([card("a")]), { type: "pick" }, answer("easy")]);
    expect(s.current).toBeNull();
    expect(s.stats).toMatchObject({ reviewed: 1, easy: 1, again: 0 });
    expect(s.handled).toEqual(["a"]);
  });

  it("never re-adds cards answered this session when the server returns them again", () => {
    let s = run([fetched([card("a")]), { type: "pick" }, answer("good")]);
    // The server may still list "a", as a card being learned can still be due.
    s = reducer(s, fetched([card("a")]));
    expect(s.queue).toEqual([]);
    expect(phaseOf(s)).toBe("done");
  });

  it("is done once nothing is left to show", () => {
    const s = run([fetched([card("a")]), { type: "pick" }, answer("easy")]);
    expect(phaseOf(s)).toBe("done");
  });

  it("an empty first batch means there is nothing to study", () => {
    expect(phaseOf(reducer(initialState, fetched([])))).toBe("done");
  });

  it("does not double the cards when the response is applied twice", () => {
    // e.g. React StrictMode fetching twice: the second response is all duplicates.
    let s = reducer(initialState, fetched([card("a"), card("b")], { newCards: [card("n")] }));
    s = reducer(s, fetched([card("a"), card("b")], { newCards: [card("n")] }));
    expect(s.queue.map((c) => c.id).sort()).toEqual(["a", "b", "n"]);
  });

  it("recovers from a failed fetch", () => {
    let s = reducer(initialState, { type: "fetchFailed" });
    expect(phaseOf(s)).toBe("error");
    s = reducer(s, { type: "retryFetch" });
    expect(phaseOf(s)).toBe("loading");
  });
});

describe("cards still being learned", () => {
  it("are not put back in the session after Hard or Good", () => {
    for (const rating of ["hard", "good"] as const) {
      const s = run([fetched([card("a"), card("b")]), { type: "pick" }, answer(rating)]);
      expect(s.queue.map((c) => c.id)).toEqual(["b"]);
    }
  });

  it("end the session when the queue runs out", () => {
    const s = run([
      fetched([card("a"), card("b")]),
      { type: "pick" },
      answer("good"),
      { type: "pick" },
      answer("easy"),
    ]);
    expect(phaseOf(s)).toBe("done");
  });

  it("are not put back once a missed card is finally answered Good", () => {
    const s = run([
      fetched([card("a")]),
      { type: "pick" },
      answer("again"),
      { type: "pick" },
      { type: "acknowledgeRepeat" },
      answer("good"),
    ]);
    expect(s.queue).toEqual([]);
  });
});

describe("againPosition", () => {
  it("sends the card to the very end when fewer than ten cards are left", () => {
    for (const n of [0, 1, 5, 9]) {
      for (const r of [0, 0.5, 0.99]) expect(againPosition(n, r)).toBe(n);
    }
  });

  it("goes 10 to 15 cards back, however long the queue is", () => {
    for (const n of [20, 60, 500]) {
      expect(againPosition(n, 0)).toBe(10);
      expect(againPosition(n, 0.999)).toBe(15);
    }
  });

  it("is monotonic in the random value and uses the whole range", () => {
    let last = -1;
    const seen = new Set<number>();
    for (let r = 0; r < 1; r += 0.05) {
      const p = againPosition(60, r);
      expect(p).toBeGreaterThanOrEqual(last);
      expect(p).toBeGreaterThanOrEqual(10);
      expect(p).toBeLessThanOrEqual(15);
      seen.add(p);
      last = p;
    }
    expect(seen.size).toBe(6);
  });
});

describe("missed cards", () => {
  it("go back into the queue instead of waiting", () => {
    const s = run([fetched([card("a"), card("b"), card("c")]), { type: "pick" }, answer("again")]);
    // Only two cards were left, so it goes after both.
    expect(s.queue.map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(s.queue[2]!.state).toBe("learning");
    expect(s.stats.again).toBe(1);
    expect(s.handled).toEqual(["a"]);
  });

  it("treat a forgotten review card (relearning) the same way", () => {
    const known = { ...card("a"), state: "review" as const };
    const s = run([fetched([known, card("b")]), { type: "pick" }, answer("again")]);
    expect(s.queue.map((c) => c.id)).toEqual(["b", "a"]);
    expect(s.queue[1]!.state).toBe("relearning");
  });

  it("return 10 to 15 cards later, however many cards are left", () => {
    for (const [n, random, at] of [[21, 0, 10], [21, 0.999, 15], [200, 0.5, 13]] as const) {
      const s = run([fetched(ids(n)), { type: "pick" }, answer("again", random)]);
      expect(s.queue).toHaveLength(n);
      expect(s.queue[at]!.id).toBe("c1");
      expect(s.queue.slice(0, at).map((c) => c.id)).toEqual(ids(at, 2).map((c) => c.id));
    }
  });

  it("do not come back in the order they were missed", () => {
    // Miss c1, c2, and c3 in turn, with different jitter each time.
    let s = run([fetched(ids(30))]);
    for (const random of [0.9, 0.1, 0.5]) {
      s = reducer(s, { type: "pick" });
      s = reducer(s, answer("again", random));
    }
    const order = s.queue.map((c) => c.id).filter((id) => ["c1", "c2", "c3"].includes(id));
    expect(order).not.toEqual(["c1", "c2", "c3"]);
    expect(new Set(order).size).toBe(3);
  });

  it("do not trigger a pause when other cards come first", () => {
    const s = run([fetched(ids(3)), { type: "pick" }, answer("again"), { type: "pick" }]);
    expect(s.current?.id).toBe("c2");
    expect(s.repeatNotice).toBe(false);
  });
});

describe("missed cards in a long session", () => {
  it("go back into the queue at once", () => {
    const s = run([fetched(ids(100)), { type: "pick" }, answer("again", 0.5)]);
    expect(s.queue.findIndex((c) => c.id === "c1")).toBe(13);
    expect(remaining(s)).toBe(100);
  });
});

describe("answers that cannot be saved", () => {
  it("end the session when no card is left to show", () => {
    const s = run([fetched([card("a")]), { type: "pick" }, answer("good"), { type: "saveStalled" }]);
    expect(s.ended).toBe(true);
    expect(phaseOf(s)).toBe("done");
    expect(s.lastAnswer).toBeNull();
  });

  it("leave the session alone while there are cards to show", () => {
    const s = run([fetched(ids(3)), { type: "pick" }, answer("good"), { type: "saveStalled" }]);
    expect(s.ended).toBe(false);
    expect(s.queue).toHaveLength(2);
    expect(run([{ type: "pick" }, { type: "saveStalled" }], s).ended).toBe(false); // one is on screen
  });
});

describe("the pause before the same card comes straight back", () => {
  const missOnlyCard = () =>
    run([fetched([card("a")]), { type: "pick" }, answer("again"), { type: "pick" }]);

  it("holds the card behind a notice when it is the only one left", () => {
    const s = missOnlyCard();
    expect(s.current?.id).toBe("a");
    expect(s.repeatNotice).toBe(true);
    expect(phaseOf(s)).toBe("card");
  });

  it("cannot be revealed until the notice is acknowledged", () => {
    let s = reducer(missOnlyCard(), { type: "reveal" });
    expect(s.revealed).toBe(false);
    s = reducer(s, { type: "acknowledgeRepeat" });
    expect(s.repeatNotice).toBe(false);
    s = reducer(s, { type: "reveal" });
    expect(s.revealed).toBe(true);
  });

  it("goes away once the card is answered, and a second miss shows it again", () => {
    let s = reducer(missOnlyCard(), { type: "acknowledgeRepeat" });
    s = run([{ type: "reveal" }, answer("again"), { type: "pick" }], s);
    expect(s.repeatNotice).toBe(true);
  });

  it("is not shown for a card that was not just missed", () => {
    const s = run([
      fetched([card("a"), card("b")]),
      { type: "pick" },
      answer("again"),
      { type: "pick" }, // b
      answer("easy"),
      { type: "pick" }, // a
    ]);
    expect(s.current?.id).toBe("a");
    expect(s.repeatNotice).toBe(false);
  });
});

describe("ending a session early", () => {
  const started = () =>
    run([fetched(ids(5)), { type: "pick" }, answer("good"), { type: "pick" }]);

  it("moves to the finished phase straight away, keeping what was answered", () => {
    const s = reducer(started(), { type: "end" });
    expect(phaseOf(s)).toBe("done");
    expect(s.stats).toMatchObject({ reviewed: 1, good: 1 });
    expect(s.handled).toEqual(["c1"]);
  });

  it("can be done from any phase, including before anything has loaded", () => {
    expect(phaseOf(reducer(initialState, { type: "end" }))).toBe("done");
    expect(phaseOf(reducer(reducer(initialState, { type: "fetchFailed" }), { type: "end" }))).toBe("done");
  });

  it("is harmless to do twice", () => {
    const once = reducer(started(), { type: "end" });
    expect(reducer(once, { type: "end" })).toBe(once);
  });

  it("still counts an answer that was being saved when the session ended", () => {
    const s = run([{ type: "end" }, answer("easy")], started());
    expect(phaseOf(s)).toBe("done");
    expect(s.stats).toMatchObject({ reviewed: 2, good: 1, easy: 1 });
  });
});

describe("the number of cards left", () => {
  const fetchedNew = (n: number, newMore: number): Action => fetched([], { newCards: ids(n), newMore });
  const left = (actions: Action[]) => remaining(run(actions));

  it("counts down for every answered card when there are no more new cards to come", () => {
    const start: Action[] = [fetchedNew(3, 0), { type: "pick" }];
    expect(left(start)).toBe(3);
    expect(left([...start, answer("good")])).toBe(2);
    expect(left([...start, answer("easy")])).toBe(2);
  });

  it("does not count down for a new card answered Good or Easy, since another new card takes its place", () => {
    const start: Action[] = [fetchedNew(3, 5), { type: "pick" }];
    expect(left(start)).toBe(3);
    expect(left([...start, answer("good")])).toBe(3);
    expect(left([...start, answer("easy")])).toBe(3);
  });

  it("does count down for a new card answered Hard, which uses up the daily limit", () => {
    const start: Action[] = [fetchedNew(3, 5), { type: "pick" }];
    expect(left([...start, answer("hard")])).toBe(2);
  });

  it("stays the same for Again, as the card is shown once more", () => {
    const start: Action[] = [fetchedNew(3, 5), { type: "pick" }];
    expect(left([...start, answer("again")])).toBe(3);
  });

  it("only makes room for as many new cards as there are", () => {
    const start: Action[] = [fetchedNew(4, 2), { type: "pick" }];
    const two = [...start, answer("good"), { type: "pick" } as Action, answer("good")];
    expect(left(two)).toBe(4 - 2 + 2); // two answered, two made room for
    const three = [...two, { type: "pick" } as Action, answer("good")];
    expect(left(three)).toBe(4 - 3 + 2); // no more room: it counts down again
  });

  it("does not count down for a card that was already being studied", () => {
    const studied = { ...card("s"), state: "review" as const };
    const actions: Action[] = [fetched([studied, card("b"), card("c")], { newMore: 5 }), { type: "pick" }];
    expect(left([...actions, answer("good")])).toBe(2); // it counts down: not a new card
  });

  it("forgets what was made room for once the new cards arrive, and takes the new figure", () => {
    const s = run([fetchedNew(2, 3), { type: "pick" }, answer("good"), { type: "pick" }, answer("good")]);
    expect(s.unlocked).toBe(2);
    const next = reducer(s, { type: "newFetched", cards: ids(2, 10), more: 1 });
    expect(next.unlocked).toBe(0);
    expect(next.newMore).toBe(1);
    expect(remaining(next)).toBe(2);
  });

  it("waits for more when the last card is a new one answered Good or Easy, instead of ending", () => {
    for (const rating of ["good", "easy"] as const) {
      const s = run([fetchedNew(1, 1), { type: "pick" }, answer(rating)]);
      expect(phaseOf(s)).toBe("loading");
      expect(wantsNewCards(s)).toBe(true);
      expect(remaining(s)).toBe(1);
    }
  });

  it("ends after the last card when there are no more new cards to come", () => {
    const s = run([fetchedNew(1, 0), { type: "pick" }, answer("good")]);
    expect(phaseOf(s)).toBe("done");
  });

  it("ends when the new cards that were asked for do not come", () => {
    const s = run([fetchedNew(1, 1), { type: "pick" }, answer("good"), { type: "newFetched", cards: [], more: 0 }]);
    expect(phaseOf(s)).toBe("done");
  });

  it("treats a response with no figure as having no more new cards", () => {
    const s = run([fetched(ids(2)), { type: "pick" }, answer("good")]);
    expect(remaining(s)).toBe(1);
  });

  it("starts afresh when told to keep going", () => {
    const s = run([fetched(ids(1)), { type: "pick" }, answer("good"), { type: "restart" }]);
    expect(s).toEqual(initialState);
  });
});

describe("holding the new cards back while there is a backlog", () => {
  const withNew = (due: StudyCardView[], count = 3) => fetched(due, { newCards: ids(count, 50), newMore: 0 });
  const isNew = (c: StudyCardView) => c.id.startsWith("c");

  it("keeps them out of the queue while more than the limit are due, but counts them", () => {
    const s = run([withNew(reviews(BACKLOG_LIMIT + 1))]);
    expect(s.queue).toHaveLength(BACKLOG_LIMIT + 1);
    expect(s.queue.some(isNew)).toBe(false);
    expect(s.held).toHaveLength(3);
    expect(remaining(s)).toBe(BACKLOG_LIMIT + 1 + 3);
  });

  it("lets them in at once when no more than the limit are due, the first of them opening the session", () => {
    const s = run([withNew(reviews(BACKLOG_LIMIT))]);
    expect(s.held).toEqual([]);
    expect(s.queue).toHaveLength(BACKLOG_LIMIT + 3);
    expect(isNew(s.queue[0]!)).toBe(true);
  });

  it("lets them in once the cards left come down to the limit, 1 to 3 cards in", () => {
    let s = run([withNew(reviews(BACKLOG_LIMIT + 1)), { type: "pick" }]);
    expect(s.held).toHaveLength(3); // the card on screen is still due: more than the limit are left
    s = reducer(s, answer("good", 0.5));
    expect(s.held).toEqual([]);
    expect(s.queue).toHaveLength(BACKLOG_LIMIT + 3);
    const at = s.queue.findIndex(isNew);
    expect(at).toBeGreaterThanOrEqual(1);
    expect(at).toBeLessThanOrEqual(3);
    // The due cards keep their order.
    expect(s.queue.filter((c) => !isNew(c)).map((c) => c.id)).toEqual(reviews(BACKLOG_LIMIT).map((c) => `r${Number(c.id.slice(1)) + 1}`));
  });

  it("does not count a missed card as done: it is still due, so the new cards wait", () => {
    let s = run([withNew(reviews(BACKLOG_LIMIT + 1)), { type: "pick" }]);
    s = reducer(s, answer("again", 0.5));
    expect(s.held).toHaveLength(3);
    expect(s.queue.filter((c) => !isNew(c))).toHaveLength(BACKLOG_LIMIT + 1);
  });

  it("does not count the new cards themselves toward the backlog", () => {
    const s = run([fetched(reviews(BACKLOG_LIMIT - 10), { newCards: ids(50, 50) })]);
    expect(s.held).toEqual([]);
  });

  it("lets in new cards that arrive later at once, when the backlog is cleared", () => {
    const s = run([fetched(reviews(3), { newMore: 2 }), { type: "pick" }]);
    const next = reducer(s, { type: "newFetched", cards: [card("n1")], more: 1, random: 0 });
    expect(next.held).toEqual([]);
    expect(next.queue.some((c) => c.id === "n1")).toBe(true);
    expect(next.queue.findIndex((c) => c.id === "n1")).toBeGreaterThanOrEqual(1); // not first: the session is under way
  });

  it("drops new cards it already has", () => {
    const s = run([fetched([], { newCards: [card("n1"), card("n2")], newMore: 2 }), { type: "pick" }]);
    const next = reducer(s, { type: "newFetched", cards: [card("n1"), card("n2"), card("n3")], more: 0 });
    expect([next.current, ...next.queue].map((c) => c?.id).sort()).toEqual(["n1", "n2", "n3"]);
  });

  it("does not end the session while new cards are held back", () => {
    const s = run([withNew(reviews(BACKLOG_LIMIT + 1)), { type: "saveStalled" }]);
    expect(s.ended).toBe(false);
  });
});

describe("undoing the last answer", () => {
  const withId = (rating: "again" | "hard" | "good" | "easy", id = "r1"): Action => ({
    type: "answered",
    rating,
    random: 0.5,
    clientReviewId: id,
  });
  const start = (n = 3, extra: { newMore?: number } = {}): Action[] => [fetched(ids(n), extra), { type: "pick" }];
  const left = (s: SessionState) => remaining(s);

  it("remembers the latest answer, and only when it was sent with an id", () => {
    const s = run([...start(), withId("good")]);
    expect(s.lastAnswer).toMatchObject({ clientReviewId: "r1", rating: "good", wasHandled: false, madeRoom: false });
    expect(s.lastAnswer!.card.id).toBe("c1");
    expect(run([...start(), answer("good")]).lastAnswer).toBeNull();
    // A later answer replaces it: only the latest can be undone.
    const two = run([...start(), withId("good", "r1"), { type: "pick" }, withId("easy", "r2")]);
    expect(two.lastAnswer!.clientReviewId).toBe("r2");
  });

  it("puts the card back on screen with its answer showing, and the session as it was", () => {
    const before = run(start());
    const s = run([withId("good"), { type: "undone" }], before);
    expect(s.current!.id).toBe("c1");
    expect(s.current!.state).toBe("new"); // as it was shown, not as it became
    expect(s.revealed).toBe(true);
    expect(s.handled).toEqual([]);
    expect(s.stats).toEqual(before.stats);
    expect(s.lastAnswer).toBeNull();
    expect(s.queue.map((c) => c.id)).toEqual(["c2", "c3"]);
    expect(left(s)).toBe(left(before));
  });

  it("takes a missed card back out of the queue, and keeps it counted once", () => {
    const before = run(start(10));
    const missed = run([withId("again")], before);
    expect(missed.queue.some((c) => c.id === "c1")).toBe(true);
    const s = reducer(missed, { type: "undone" });
    expect(s.queue.filter((c) => c.id === "c1")).toHaveLength(0);
    expect(s.current!.id).toBe("c1");
    expect(s.lastAgainId).toBe(before.lastAgainId);
    expect(left(s)).toBe(left(before));
  });

  it("keeps a card that was missed earlier among the answered ones", () => {
    // c1 is missed and goes behind c2; c2 is answered; c1 comes round again and is answered Good.
    // Undoing that second answer must not make it look as if c1 had never been answered.
    const s = run([
      fetched(ids(2)),
      { type: "pick" },
      answer("again"),
      { type: "pick" },
      answer("good"),
      { type: "pick" },
      withId("good", "second"),
      { type: "undone" },
    ]);
    expect(s.current!.id).toBe("c1");
    expect(s.handled).toContain("c1");
    expect(s.lastAnswer).toBeNull();
  });

  it("sends the next card, already on screen, back to the front of the queue", () => {
    const s = run([...start(), withId("good"), { type: "pick" }, { type: "undone" }]);
    expect(s.current!.id).toBe("c1");
    expect(s.queue.map((c) => c.id)).toEqual(["c2", "c3"]);
  });

  it("brings the session back from finished when the last card is taken back", () => {
    const s = run([...start(1), withId("easy")]);
    expect(phaseOf(s)).toBe("done");
    const back = reducer(s, { type: "undone" });
    expect(phaseOf(back)).toBe("card");
    expect(back.stats.reviewed).toBe(0);
  });

  it("takes back the room a known new card made for another one", () => {
    const before = run(start(3, { newMore: 5 }));
    const answered = run([withId("good")], before);
    expect(answered.unlocked).toBe(1);
    const s = reducer(answered, { type: "undone" });
    expect(s.unlocked).toBe(0);
    expect(left(s)).toBe(left(before));
  });

  it("does not take back room that arrived with new cards in the meantime", () => {
    // The last card is a known new card: the answer makes room and the next request delivers the new card.
    let s = run([...start(1, { newMore: 1 }), withId("good")]);
    expect(s.unlocked).toBe(1);
    s = reducer(s, { type: "newFetched", cards: ids(1, 10), more: 0 });
    expect(s.unlocked).toBe(0);
    s = reducer(s, { type: "undone" });
    expect(s.unlocked).toBe(0);
    expect(s.queue.map((c) => c.id)).toEqual(["c10"]);
  });

  it("does nothing when there is no answer to take back, or the session was ended", () => {
    const fresh = run(start());
    expect(reducer(fresh, { type: "undone" })).toBe(fresh);
    const ended = run([withId("good"), { type: "end" }], fresh);
    expect(ended.lastAnswer).toBeNull();
    expect(reducer(ended, { type: "undone" })).toBe(ended);
  });

  it("stops being offered when the server refuses it, but only for the answer it was set for", () => {
    const s = run([...start(), withId("good", "r1")]);
    expect(reducer(s, { type: "undoExpired", clientReviewId: "someone-else" })).toBe(s);
    expect(reducer(s, { type: "undoExpired", clientReviewId: "r1" }).lastAnswer).toBeNull();
    expect(reducer(s, { type: "undoExpired" }).lastAnswer).toBeNull();
  });

  it("starts afresh with a new session", () => {
    expect(run([...start(), withId("good"), { type: "restart" }]).lastAnswer).toBeNull();
  });
});

describe("new cards that arrive later", () => {
  const first = fetched(reviews(10), { newMore: 3 });

  it("works them in from the front of the queue, after 1 to 3 other cards", () => {
    const s = run([first, { type: "pick" }]);
    const next = reducer(s, { type: "newFetched", cards: [card("n1"), card("n2")], more: 1, random: 0 });
    const order = next.queue.map((c) => c.id);
    const at1 = order.indexOf("n1");
    const at2 = order.indexOf("n2");
    expect(at1).toBeGreaterThanOrEqual(1); // not first: 1 to 3 other cards come before it
    expect(at1).toBeLessThanOrEqual(3);
    expect(at2 - at1).toBeGreaterThanOrEqual(2); // and 1 to 3 more between the two
    expect(at2 - at1).toBeLessThanOrEqual(4);
    expect(order.filter((id) => id.startsWith("r"))).toEqual(["r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10"]);
  });

  it("does not ask until the last new card in the queue is used up", () => {
    const withNew = run([fetched(reviews(3), { newCards: [card("n1")], newMore: 2 }), { type: "pick" }, answer("good")]);
    expect(withNew.unlocked).toBe(1);
    expect(wantsNewCards(withNew)).toBe(true);
    const stillNew = run([fetched(reviews(3), { newCards: [card("n1"), card("n2")], newMore: 2 }), { type: "pick" }, answer("good")]);
    expect(wantsNewCards(stillNew)).toBe(false);
  });

  it("does not ask while the card on screen is a new one", () => {
    const s = run([
      fetched([], { newCards: [card("n1"), card("n2")], newMore: 2 }),
      { type: "pick" },
      answer("good"),
      { type: "pick" },
    ]);
    expect(s.current?.id).toBe("n2");
    expect(wantsNewCards(s)).toBe(false);
  });

  it("does not ask before the session has loaded, or while new cards are held back", () => {
    expect(wantsNewCards(initialState)).toBe(false);
    expect(wantsNewCards({ ...run([fetched(ids(1))]), unlocked: 1, held: ids(1, 9) })).toBe(false);
  });
});
