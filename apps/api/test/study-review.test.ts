import { PGlite } from "@electric-sql/pglite";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createFsrsScheduler } from "../src/srs/engine.js";
import { studyDayStart } from "../src/study/day.js";
import { seed } from "../src/db/seed.js";
import * as schema from "../src/db/schema.js";
import {
  concepts,
  entries,
  entrySentences,
  reviewLogs,
  sentences,
  userCards,
  users,
} from "../src/db/schema.js";

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
let app: FastifyInstance;
let pg: PGlite;
let cookies: { session: string };
let userId: string;

type Card = {
  id: string;
  state: string;
  fromLanguage: string;
  front: { lemma: string }[];
  sentences: { front: string[][]; back: string[][] };
};

const get = async (url: string, c = cookies) =>
  app.inject({ method: "GET", url, cookies: c });
// A session's cards: the ones that are due, then the new ones, which come in a request of their own.
const studyFor = async (c = cookies) => {
  const due = (await get("/study", c)).json() as {
    counts: { learning: number; review: number; new: number };
    cards: Card[];
  };
  const fresh = (await get("/study/new", c)).json() as { cards: Card[]; more: number };
  return { ...due, cards: [...due.cards, ...fresh.cards], more: fresh.more };
};
const study = () => studyFor();
const review = (
  userCardId: string,
  rating: string,
  extra: Record<string, unknown> = {},
  c = cookies,
) =>
  app.inject({
    method: "POST",
    url: "/reviews",
    cookies: c,
    payload: { userCardId, rating, clientReviewId: randomUUID(), ...extra },
  });

async function register(email: string) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery" },
  });
  return {
    cookies: { session: res.cookies.find((c) => c.name === "session")!.value },
    id: res.json().user.id as string,
  };
}

beforeAll(async () => {
  pg = new PGlite();
  db = drizzle(pg, { schema, casing: "snake_case" });
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seed(db);

  // Example sentences for "dog" in both languages.
  const dogEntries = await db.select().from(entries);
  for (const [language, text] of [
    ["en", "The dog barks."],
    ["nl", "De hond blaft."],
  ] as const) {
    const entry = dogEntries.find((e) => e.language === language && e.lemma === (language === "en" ? "dog" : "hond"))!;
    const [s] = await db.insert(sentences).values({ language, text }).returning();
    await db.insert(entrySentences).values({ entryId: entry.id, sentenceId: s!.id });
  }

  app = await buildApp({ db, logger: false, scheduler: createFsrsScheduler({ fuzz: false }) });

  const me = await register("learner@example.com");
  cookies = me.cookies;
  userId = me.id;

  const packs = await app.inject({ method: "GET", url: "/packs" });
  await app.inject({
    method: "POST",
    url: `/packs/${packs.json().packs[0].id}/add`,
    cookies,
    payload: { fromLanguage: "en", toLanguage: "nl" },
  });
}, 60_000);

afterAll(async () => {
  await app.close();
  await pg.close();
});

const setLimit = (n: number) =>
  db.update(users).set({ dailyNewCardLimit: n }).where(eq(users.id, userId));

describe("GET /study", () => {
  it("requires authentication", async () => {
    expect((await app.inject({ method: "GET", url: "/study" })).statusCode).toBe(401);
  });

  it("offers new cards with entries and example sentences", async () => {
    const { counts, cards } = await study();
    expect(counts).toEqual({ learning: 0, review: 0, new: 3 });
    expect(cards).toHaveLength(3);
    // New cards come in pack order.
    expect(cards.map((c) => c.front[0]?.lemma)).toEqual(["dog", "house", "water"]);
    const dog = cards.find((c) => c.front[0]?.lemma === "dog")!;
    expect(dog.sentences).toEqual({ front: [["The dog barks."]], back: [["De hond blaft."]] });
    const house = cards.find((c) => c.front[0]?.lemma === "house")!;
    expect(house.sentences).toEqual({ front: [[]], back: [[]] });
  });

  it("validates query params", async () => {
    expect((await get("/study?pair=english")).statusCode).toBe(400);
    expect((await get("/study/new?pair=english")).statusCode).toBe(400);
    expect((await get("/study/new?limit=0")).statusCode).toBe(400);
    expect((await get("/study/new?limit=101")).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/study/new" })).statusCode).toBe(401);
  });

  it("gives as many new cards as asked for, or by default what the daily limit allows", async () => {
    await setLimit(2);
    const asked = (await get("/study/new?limit=3")).json() as { cards: Card[]; more: number };
    expect(asked.cards).toHaveLength(3);
    expect(asked.more).toBe(0);
    const byDefault = (await get("/study/new")).json() as { cards: Card[]; more: number };
    expect(byDefault.cards).toHaveLength(2);
    expect(byDefault.more).toBe(1);
    await setLimit(20);
  });

  it("caps new cards at the daily limit", async () => {
    await setLimit(2);
    const { counts, cards } = await study();
    expect(counts.new).toBe(2);
    expect(cards).toHaveLength(2);
    await setLimit(20);
  });

  it("is read-only: repeated calls return the same cards", async () => {
    const a = (await study()).cards.map((c) => c.id).sort();
    const b = (await study()).cards.map((c) => c.id).sort();
    expect(a).toEqual(b);
  });
});

describe("POST /reviews", () => {
  let dogId: string;
  let houseId: string;
  let dogReviewId: string;

  it("validates input and requires authentication", async () => {
    const { cards } = await study();
    dogId = cards.find((c) => c.front[0]?.lemma === "dog")!.id;
    houseId = cards.find((c) => c.front[0]?.lemma === "house")!.id;

    const unauth = await app.inject({
      method: "POST",
      url: "/reviews",
      payload: { userCardId: dogId, rating: "good", clientReviewId: randomUUID() },
    });
    expect(unauth.statusCode).toBe(401);
    expect((await review(dogId, "perfect")).statusCode).toBe(400);
    const noId = await app.inject({
      method: "POST",
      url: "/reviews",
      cookies,
      payload: { userCardId: dogId, rating: "good" },
    });
    expect(noId.statusCode).toBe(400);
    expect((await review("00000000-0000-0000-0000-000000000000", "good")).statusCode).toBe(404);
  });

  it("schedules a new card into learning and logs the answer", async () => {
    dogReviewId = randomUUID();
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/reviews",
      cookies,
      payload: { userCardId: dogId, rating: "good", clientReviewId: dogReviewId, timeTakenMs: 1234 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ userCardId: dogId, state: "learning", replayed: false });
    // reviewedAt is the server clock; dueAt - reviewedAt is the learning step (10 minutes).
    expect(new Date(body.dueAt).getTime() - new Date(body.reviewedAt).getTime()).toBe(10 * 60_000);
    const minutesAway = (new Date(body.dueAt).getTime() - before) / 60_000;
    expect(minutesAway).toBeGreaterThan(9.9);
    expect(minutesAway).toBeLessThan(10.1);

    const [log] = await db.select().from(reviewLogs).where(eq(reviewLogs.clientReviewId, dogReviewId));
    expect(log).toMatchObject({
      userCardId: dogId,
      userId,
      rating: "good",
      stateBefore: "new",
      stateAfter: "learning",
      timeTakenMs: 1234,
    });
    const [card] = await db.select().from(userCards).where(eq(userCards.id, dogId));
    expect(card).toMatchObject({ state: "learning", repetitions: 1 });
    expect(card!.lastReviewedAt).not.toBeNull();
  });

  it("is idempotent for a retried clientReviewId", async () => {
    const [before] = await db.select().from(userCards).where(eq(userCards.id, dogId));
    const res = await app.inject({
      method: "POST",
      url: "/reviews",
      cookies,
      payload: { userCardId: dogId, rating: "good", clientReviewId: dogReviewId },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: "learning", replayed: true });
    expect(new Date(res.json().dueAt)).toEqual(before!.dueAt);

    const logs = await db.select().from(reviewLogs).where(eq(reviewLogs.userCardId, dogId));
    expect(logs).toHaveLength(1);
    const [after] = await db.select().from(userCards).where(eq(userCards.id, dogId));
    expect(after).toEqual(before);
  });

  it("rejects reusing a clientReviewId for a different card", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/reviews",
      cookies,
      payload: { userCardId: houseId, rating: "good", clientReviewId: dogReviewId },
    });
    expect(res.statusCode).toBe(409);
  });

  it("handles concurrent retries of the same answer as one review", async () => {
    const id = randomUUID();
    const payload = { userCardId: houseId, rating: "easy", clientReviewId: id };
    const results = await Promise.all(
      [1, 2, 3].map(() => app.inject({ method: "POST", url: "/reviews", cookies, payload })),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(results.filter((r) => r.json().replayed === false)).toHaveLength(1);
    const logs = await db.select().from(reviewLogs).where(eq(reviewLogs.userCardId, houseId));
    expect(logs).toHaveLength(1);
  });

  it("does not let users review each other's cards", async () => {
    const other = await register("other@example.com");
    expect((await review(dogId, "good", {}, other.cookies)).statusCode).toBe(404);
  });
});

describe("study queue after reviews", () => {
  it("does not offer a card being learned before it is due", async () => {
    // dog was just answered, so it is in learning and due in 10 minutes: not yet.
    const batch = await study();
    expect(batch.counts.learning).toBe(0);
    expect(batch.cards.some((c) => c.state === "learning")).toBe(false);

    const res = (await get("/study/counts")).json() as { counts: { learning: number } };
    expect(res.counts.learning).toBe(0);

    // Let it come due, for the tests that follow.
    await db
      .update(userCards)
      .set({ dueAt: new Date(Date.now() - 60_000) })
      .where(eq(userCards.state, "learning"));
  });

  it("offers a learning card once it is due, alongside new cards", async () => {
    const { counts, cards } = await study();
    expect(counts.learning).toBe(1);
    const dog = cards.find((c) => c.state === "learning")!;
    expect(dog.front[0]!.lemma).toBe("dog");
    // The new card (water) comes after the due ones here: the session decides where it goes.
    expect(cards.map((c) => c.state)).toEqual(["learning", "new"]);
  });

  it("keeps graduated cards out until they are due, then offers them as reviews", async () => {
    const before = await study();
    expect(before.counts.review).toBe(0);
    expect(before.cards.some((c) => c.front[0]?.lemma === "house")).toBe(false);

    const [house] = await db
      .select()
      .from(userCards)
      .where(eq(userCards.state, "review"));
    expect(house).toBeDefined();
    // A day overdue: last reviewed nine days ago, due yesterday.
    await db
      .update(userCards)
      .set({
        dueAt: new Date(Date.now() - 24 * 3_600_000),
        lastReviewedAt: new Date(Date.now() - 9 * 24 * 3_600_000),
      })
      .where(eq(userCards.id, house!.id));

    const after = await study();
    expect(after.counts.review).toBe(1);
    // The review (the likeliest to be forgotten) comes first, then the learning card (recalled a
    // moment ago); the new card comes separately, after them here.
    expect(after.cards.map((c) => c.state)).toEqual(["review", "learning", "new"]);
  });

  it("does not count new cards that were marked Good or Easy against the daily limit", async () => {
    // dog (Good) and house (Easy) were new cards seen today, but they were already known.
    // With a limit of 1 the one remaining new card is still available; if they counted, none would be.
    await setLimit(1);
    const { counts, cards } = await study();
    expect(counts.new).toBe(1);
    expect(cards.some((c) => c.state === "new")).toBe(true);
    await setLimit(20);
  });
});

// Sign-ups are rate limited, so the tests below share one user and clear their cards each time.
let scratch: { cookies: { session: string }; id: string } | undefined;
async function scratchUser() {
  scratch ??= await register("scratch@example.com");
  await db.delete(userCards).where(eq(userCards.userId, scratch.id));
  return scratch;
}

describe("new card priority", () => {
  // dog, house, water were added in that order, all en->nl and new. Which of them
  // comes first depends on the state of the reverse (nl->en) card.
  async function setup(reverseOf: "dog" | "house" | "water", reverseState: "review" | "learning" | "relearning" | "new") {
    const me = await scratchUser();
    const cs = await db.select().from(concepts);
    const id = (key: string) => cs.find((c) => c.key === key)!.id;
    const day = (n: number) => new Date(Date.now() - (10 - n) * 86_400_000);
    await db.insert(userCards).values([
      { userId: me.id, conceptId: id("dog"), fromLanguage: "en", toLanguage: "nl", addedAt: day(1) },
      { userId: me.id, conceptId: id("house"), fromLanguage: "en", toLanguage: "nl", addedAt: day(2) },
      { userId: me.id, conceptId: id("water"), fromLanguage: "en", toLanguage: "nl", addedAt: day(3) },
      {
        userId: me.id,
        conceptId: id(reverseOf),
        fromLanguage: "nl",
        toLanguage: "en",
        state: reverseState,
        dueAt: new Date(Date.now() + 5 * 86_400_000),
        addedAt: day(0),
      },
    ]);
    return me.cookies;
  }
  // The new English to Dutch cards, in the order a session offers them.
  const newOrder = async (c: { session: string }) =>
    (await studyFor(c)).cards
      .filter((x) => x.state === "new" && x.fromLanguage === "en")
      .map((x) => `${x.front[0]?.lemma}`);

  it("puts a new card first when its reverse is in review or relearning", async () => {
    for (const state of ["review", "relearning"] as const) {
      const c = await setup("house", state);
      // house was added after dog, but its reverse is known.
      expect(await newOrder(c)).toEqual(["house", "dog", "water"]);
    }
  });

  it("keeps the usual order when the reverse is only learning", async () => {
    const c = await setup("house", "learning");
    expect(await newOrder(c)).toEqual(["dog", "house", "water"]);
  });

  it("puts a word last when its other direction is also new, as that is offered after the other words", async () => {
    // house is new both ways, so only one direction of it comes before the other words are all shown.
    const c = await setup("house", "new");
    expect(await newOrder(c)).toEqual(["dog", "water", "house"]);
  });

  it("applies in a mixed session too, ahead of older new cards", async () => {
    const c = await setup("dog", "review");
    // The nl->en dog card is a review that is not due, so only the new cards are offered.
    expect(await newOrder(c)).toEqual(["dog", "house", "water"]);
    const c2 = await setup("water", "review");
    expect(await newOrder(c2)).toEqual(["water", "dog", "house"]);
  });
});

describe("study queue order", () => {
  // A review due now, with a stability and age that make it more or less likely to be forgotten.
  async function reviews(specs: { key: string; stability: number; daysAgo: number }[], newKeys: string[] = []) {
    const me = await scratchUser();
    const cs = await db.select().from(concepts);
    const id = (key: string) => cs.find((c) => c.key === key)!.id;
    const day = 86_400_000;
    await db.insert(userCards).values([
      ...specs.map((s) => ({
        userId: me.id,
        conceptId: id(s.key),
        fromLanguage: "en",
        toLanguage: "nl",
        state: "review" as const,
        stability: s.stability,
        difficulty: 5,
        intervalDays: s.stability,
        repetitions: 3,
        lastReviewedAt: new Date(Date.now() - s.daysAgo * day),
        dueAt: new Date(Date.now() - 1000),
      })),
      ...newKeys.map((k) => ({ userId: me.id, conceptId: id(k), fromLanguage: "en", toLanguage: "nl" })),
    ]);
    return me.cookies;
  }
  const order = async (c: { session: string }) =>
    (await studyFor(c)).cards.map((x) => `${x.state}:${x.front[0]?.lemma}`);

  it("puts the review most likely to be forgotten first, not the most overdue", async () => {
    // dog: well learned (stability 100) and long overdue; house: shaky (stability 2), only a bit overdue.
    const c = await reviews([
      { key: "dog", stability: 100, daysAgo: 120 },
      { key: "house", stability: 2, daysAgo: 6 },
    ]);
    expect(await order(c)).toEqual(["review:house", "review:dog"]);
  });

  it("keeps the new cards out of the queue of due cards, which the session mixes them into", async () => {
    const c = await reviews(
      [
        { key: "dog", stability: 3, daysAgo: 8 },
        { key: "house", stability: 4, daysAgo: 8 },
      ],
      ["water"],
    );
    const out = await order(c);
    expect(out).toHaveLength(3);
    // The two reviews are in /study, in their own order, and the new card is in /study/new.
    const dueOnly = ((await get("/study", c)).json() as { cards: Card[] }).cards;
    expect(dueOnly.map((x) => x.state)).toEqual(["review", "review"]);
    expect(out[2]).toBe("new:water");
  });
});

describe("GET /study/counts", () => {
  it("requires authentication, and a language pair written as two codes if there is one", async () => {
    expect((await app.inject({ method: "GET", url: "/study/counts" })).statusCode).toBe(401);
    expect((await get("/study/counts?pair=english")).statusCode).toBe(400);
    expect((await get("/study/counts?pair=en-en")).statusCode).toBe(400);
  });

  it("is about whole decks: a direction in the query is ignored", async () => {
    const all = (await get("/study/counts")).json() as { counts: object };
    expect(((await get("/study/counts?fromLanguage=en&toLanguage=nl")).json() as { counts: object }).counts).toEqual(all.counts);
  });

  it("returns the same counts as a study batch, without any cards", async () => {
    const batch = (await get("/study")).json() as { counts: object };
    const res = (await get("/study/counts")).json() as { counts: object; cards?: unknown };
    expect(res.counts).toEqual(batch.counts);
    expect(res.cards).toBeUndefined();
  });
});

describe("no gap between sessions", () => {
  const MIN = 60_000;
  // A user with one learning card and one review card, both already due, whose last
  // answer was `lastAnswerMinutesAgo` minutes ago.
  async function user(lastAnswerMinutesAgo: number, extra: { reviewDueInMin?: number; learningDueInMin?: number } = {}) {
    const me = await scratchUser(); // clears their cards, and with them their history
    const cs = await db.select().from(concepts);
    const id = (key: string) => cs.find((c) => c.key === key)!.id;
    const [learning, review] = await db
      .insert(userCards)
      .values([
        {
          userId: me.id,
          conceptId: id("dog"),
          fromLanguage: "en",
          toLanguage: "nl",
          state: "learning",
          stability: 0.5,
          lastReviewedAt: new Date(Date.now() - lastAnswerMinutesAgo * MIN),
          dueAt: new Date(Date.now() + (extra.learningDueInMin ?? -1) * MIN),
        },
        {
          userId: me.id,
          conceptId: id("house"),
          fromLanguage: "en",
          toLanguage: "nl",
          state: "review",
          stability: 5,
          lastReviewedAt: new Date(Date.now() - 6 * 86_400_000),
          dueAt: new Date(Date.now() + (extra.reviewDueInMin ?? -60) * MIN),
        },
      ])
      .returning();
    await db.insert(reviewLogs).values({
      userCardId: learning!.id,
      userId: me.id,
      clientReviewId: randomUUID(),
      rating: "good",
      reviewedAt: new Date(Date.now() - lastAnswerMinutesAgo * MIN),
      stateBefore: "new",
      stateAfter: "learning",
      intervalBeforeDays: 0,
      intervalAfterDays: 0,
      dueAfter: new Date(Date.now() - 1 * MIN),
    });
    void review;
    return me.cookies;
  }
  const states = async (c: { session: string }) =>
    (await studyFor(c)).cards.map((x) => x.state).sort();
  const counts = async (c: { session: string }) =>
    (await get("/study/counts", c)).json() as {
      counts: { learning: number; review: number; new: number };
    };

  it("offers a learning card moments after the last answer, along with due reviews", async () => {
    const c = await user(2);
    expect(await states(c)).toEqual(["learning", "review"]);
    const res = await counts(c);
    expect(res.counts).toEqual({ learning: 1, review: 1, new: 0 });
  });

  it("does not offer a learning card before it is due, even moments away", async () => {
    const c = await user(2, { learningDueInMin: 2 });
    expect(await states(c)).toEqual(["review"]);
    expect((await counts(c)).counts).toEqual({ learning: 0, review: 1, new: 0 });
  });

  it("does not offer a review before it is due", async () => {
    const c = await user(2, { reviewDueInMin: 8 });
    expect((await counts(c)).counts).toEqual({ learning: 1, review: 0, new: 0 });
  });
});

describe("what is ready tomorrow", () => {
  const HOUR = 3_600_000;
  // Cards of the given states, due `dueInHours` from now, for a user with the given daily limit.
  async function user(
    cards: { state: "review" | "learning" | "new"; dueInHours?: number }[],
    limit = 20,
  ) {
    const me = await scratchUser();
    await db.update(users).set({ dailyNewCardLimit: limit }).where(eq(users.id, me.id));
    const cs = await db.select().from(concepts);
    await db.insert(userCards).values(
      cards.map((c, i) => ({
        userId: me.id,
        conceptId: cs[i % cs.length]!.id,
        // A different direction per lap, so the same word can be used more than once.
        fromLanguage: i < cs.length ? "en" : "nl",
        toLanguage: i < cs.length ? "nl" : "en",
        state: c.state,
        stability: c.state === "new" ? null : 5,
        lastReviewedAt: c.state === "new" ? null : new Date(Date.now() - 3 * 24 * HOUR),
        dueAt: new Date(Date.now() + (c.dueInHours ?? 0) * HOUR),
      })),
    );
    return me.cookies;
  }
  const tomorrow = async (c: { session: string }) =>
    ((await get("/study/counts", c)).json() as { tomorrow: number; counts: { review: number; new: number } });

  it("counts cards due by the end of tomorrow, and not ones due later", async () => {
    // 20 hours is always within tomorrow's study day; 60 hours never is.
    const c = await user([
      { state: "review", dueInHours: 20 },
      { state: "review", dueInHours: 20 },
      { state: "review", dueInHours: 60 },
    ]);
    const res = await tomorrow(c);
    expect(res.counts.review).toBe(0); // nothing is ready right now
    expect(res.tomorrow).toBe(2);
  });

  it("counts learning cards that fall due by then too", async () => {
    const c = await user([{ state: "learning", dueInHours: 10 }]);
    expect((await tomorrow(c)).tomorrow).toBe(1);
  });

  it("adds the new cards tomorrow's daily limit will let in", async () => {
    const c = await user(
      [{ state: "new" }, { state: "new" }, { state: "new" }],
      2, // only two new cards a day
    );
    // Today's limit is not used up here, but tomorrow's is what matters: two of the three.
    expect((await tomorrow(c)).tomorrow).toBe(2);
  });

  it("combines due cards and new cards", async () => {
    const c = await user([{ state: "review", dueInHours: 20 }, { state: "new" }, { state: "new" }], 20);
    expect((await tomorrow(c)).tomorrow).toBe(3);
  });

  it("is zero when there is nothing due soon and no new cards", async () => {
    const c = await user([{ state: "review", dueInHours: 200 }]);
    expect((await tomorrow(c)).tomorrow).toBe(0);
  });
});

describe("review cards come due at the start of a study day", () => {
  // A card on its last learning step, about to graduate when answered Good.
  async function graduate(timezone: string) {
    const me = await scratchUser();
    await db.update(users).set({ timezone }).where(eq(users.id, me.id));
    const cs = await db.select().from(concepts);
    const [card] = await db
      .insert(userCards)
      .values({
        userId: me.id,
        conceptId: cs[0]!.id,
        fromLanguage: "en",
        toLanguage: "nl",
        state: "learning",
        stability: 0.5,
        difficulty: 5,
        learningStep: 1,
        repetitions: 1,
        lastReviewedAt: new Date(Date.now() - 10 * 60_000),
        dueAt: new Date(Date.now() - 1000),
      })
      .returning();
    const res = await review(card!.id, "good", {}, me.cookies);
    expect(res.statusCode).toBe(200);
    return res.json() as { state: string; dueAt: string; intervalDays: number };
  }

  it("makes a card that graduates due at 04:00, not mid-day", async () => {
    const r = await graduate("UTC");
    expect(r.state).toBe("review");
    const due = new Date(r.dueAt);
    expect(due.getTime()).toBe(studyDayStart(due, "UTC").getTime());
    expect(due.getUTCHours()).toBe(4);
    // Within a day before the interval was up.
    const nominal = Date.now() + r.intervalDays * 86_400_000;
    expect(nominal - due.getTime()).toBeGreaterThanOrEqual(-60_000);
    expect(nominal - due.getTime()).toBeLessThan(24 * 3_600_000 + 60_000);
  });

  it("uses the user's time zone", async () => {
    const r = await graduate("America/New_York");
    const due = new Date(r.dueAt);
    expect(due.getTime()).toBe(studyDayStart(due, "America/New_York").getTime());
    expect([8, 9]).toContain(due.getUTCHours()); // 04:00 in New York is 08:00Z or 09:00Z
  });

  it("holds a card that comes due at 04:00 out of today's queue, and offers it from then", async () => {
    const me = await scratchUser();
    const cs = await db.select().from(concepts);
    const startOfToday = studyDayStart(new Date(), "UTC");
    const nextStart = new Date(studyDayStart(new Date(startOfToday.getTime() + 30 * 3_600_000), "UTC"));
    await db
      .insert(userCards)
      .values([
        // Became due when today's study day began, so it is available now.
        { userId: me.id, conceptId: cs[0]!.id, fromLanguage: "en", toLanguage: "nl", state: "review", stability: 5, difficulty: 5, lastReviewedAt: new Date(startOfToday.getTime() - 3 * 86_400_000), dueAt: startOfToday },
        // Due when tomorrow's begins, so not yet.
        { userId: me.id, conceptId: cs[1]!.id, fromLanguage: "en", toLanguage: "nl", state: "review", stability: 5, difficulty: 5, lastReviewedAt: new Date(startOfToday.getTime() - 2 * 86_400_000), dueAt: nextStart },
      ]);
    const { cards } = await studyFor(me.cookies);
    expect(cards).toHaveLength(1);
  });
});

describe("a backlog of due cards", () => {
  it("is sent whole, however many there are, with the new cards in a request of their own", async () => {
    const me = await scratchUser();
    await db.update(users).set({ dailyNewCardLimit: 5 }).where(eq(users.id, me.id));
    const original = await db.select().from(concepts);
    const extra = await db
      .insert(concepts)
      .values(Array.from({ length: 150 }, (_, i) => ({ key: `backlog-${i}`, gloss: `backlog ${i}` })))
      .returning();
    try {
      const past = new Date(Date.now() - 3_600_000);
      // The original words are new; 150 others are due for review.
      await db.insert(userCards).values([
        ...original.map((c) => ({ userId: me.id, conceptId: c.id, fromLanguage: "en", toLanguage: "nl" })),
        ...extra.map((c) => ({
          userId: me.id, conceptId: c.id, fromLanguage: "en", toLanguage: "nl", state: "review" as const, dueAt: past,
        })),
      ]);
      const due = (await get("/study", me.cookies)).json() as { cards: Card[]; counts: { review: number; new: number } };
      expect(due.cards).toHaveLength(150);
      expect(due.cards.some((c) => c.state === "new")).toBe(false);
      // The new cards still count as available.
      expect(due.counts).toMatchObject({ review: 150, new: original.length });
      const fresh = (await get("/study/new", me.cookies)).json() as { cards: Card[] };
      expect(fresh.cards).toHaveLength(original.length);
      expect(fresh.cards.every((c) => c.state === "new")).toBe(true);
    } finally {
      await db.delete(concepts).where(inArray(concepts.id, extra.map((c) => c.id)));
    }
  });
});

describe("the daily new-card limit", () => {
  // Six new cards (three words, both directions) and a limit of 2. `logs` are first looks at new
  // cards today, or at the given time, with the rating given.
  async function setup(
    logs: { rating: "again" | "hard" | "good" | "easy"; stateBefore?: "new" | "learning"; when?: Date }[],
    limit = 2,
  ) {
    const me = await scratchUser();
    await db.update(users).set({ dailyNewCardLimit: limit }).where(eq(users.id, me.id));
    const cs = await db.select().from(concepts);
    // The first cards are the ones that were looked at; they are no longer new.
    const cards = await db
      .insert(userCards)
      .values(
        ["en", "nl"].flatMap((from) =>
          cs.map((c) => ({ userId: me.id, conceptId: c.id, fromLanguage: from, toLanguage: from === "en" ? "nl" : "en" })),
        ),
      )
      .returning();
    for (const card of cards.slice(0, logs.length)) {
      await db
        .update(userCards)
        .set({ state: "learning", dueAt: new Date(Date.now() + 600_000) })
        .where(eq(userCards.id, card.id));
    }
    if (logs.length > 0)
      await db.insert(reviewLogs).values(
      logs.map((l, i) => ({
        userCardId: cards[i]!.id,
        userId: me.id,
        clientReviewId: randomUUID(),
        rating: l.rating,
        reviewedAt: l.when ?? new Date(Date.now() - 1000),
        stateBefore: l.stateBefore ?? "new",
        stateAfter: "learning" as const,
        intervalBeforeDays: 0,
        intervalAfterDays: 0,
        dueAfter: new Date(Date.now() + 600_000),
      })),
    );
    return me.cookies;
  }
  const newCount = async (c: { session: string }) =>
    ((await get("/study/counts", c)).json() as { counts: { new: number } }).counts.new;

  const limitReached = async (c: { session: string }) =>
    ((await get("/study/counts", c)).json() as { newLimitReached: boolean }).newLimitReached;

  it("says the limit has been reached once the allowance is used up and there are still new cards", async () => {
    // Limit 2, both used by words that needed learning: four new cards are left, none available.
    const c = await setup([{ rating: "again" }, { rating: "hard" }]);
    expect(await newCount(c)).toBe(0);
    expect(await limitReached(c)).toBe(true);
  });

  it("does not say so while some of the allowance is left, or when it has not been touched", async () => {
    expect(await limitReached(await setup([]))).toBe(false);
    expect(await limitReached(await setup([{ rating: "again" }]))).toBe(false);
    // Known words (Good or Easy) do not use the allowance up.
    expect(await limitReached(await setup([{ rating: "good" }, { rating: "easy" }, { rating: "good" }]))).toBe(false);
  });

  it("does not say so when the allowance is used up but there are no new cards left", async () => {
    // All six cards have been looked at: nothing new is waiting, so the limit is not what is stopping anything.
    const c = await setup([
      { rating: "again" }, { rating: "hard" }, { rating: "again" },
      { rating: "hard" }, { rating: "again" }, { rating: "hard" },
    ]);
    expect(await limitReached(c)).toBe(false);
  });

  it("says so for a limit of nothing, while there are new cards", async () => {
    expect(await limitReached(await setup([], 0))).toBe(true);
  });

  it("is forgotten the next day", async () => {
    const yesterday = new Date(Date.now() - 2 * 86_400_000);
    expect(await limitReached(await setup([{ rating: "again", when: yesterday }, { rating: "hard", when: yesterday }]))).toBe(false);
  });

  const moreNew = async (c: { session: string }) => ((await get("/study/new", c)).json() as { more: number }).more;

  it("reports the new cards beyond the day's share, which known words make room for", async () => {
    // Six new cards and a limit of 2: two are offered, four wait.
    expect(await moreNew(await setup([]))).toBe(4);
    // Two looked at and known (Good, Easy): the limit is untouched, so two of the four are offered.
    expect(await moreNew(await setup([{ rating: "good" }, { rating: "easy" }]))).toBe(2);
    // Two that needed learning use the limit up: nothing is offered, and all four wait.
    expect(await moreNew(await setup([{ rating: "again" }, { rating: "hard" }]))).toBe(4);
  });

  it("is exactly the new cards over the limit, never more than there are", async () => {
    // Six new cards: a limit of 5 leaves one waiting, a limit of 6 or more leaves none.
    expect(await moreNew(await setup([], 5))).toBe(1);
    expect(await moreNew(await setup([], 6))).toBe(0);
    expect(await moreNew(await setup([], 7))).toBe(0);
    // Two looked at and known leave four new cards: a limit of 3 leaves one waiting, 4 leaves none.
    expect(await moreNew(await setup([{ rating: "good" }, { rating: "easy" }], 3))).toBe(1);
    expect(await moreNew(await setup([{ rating: "good" }, { rating: "easy" }], 4))).toBe(0);
  });

  it("reports nothing beyond the limit when every new card is offered, or there is none", async () => {
    expect(await moreNew(await setup([], 20))).toBe(0);
    expect(await moreNew(await setup([{ rating: "good" }, { rating: "good" }, { rating: "good" }, { rating: "good" }, { rating: "good" }, { rating: "good" }]))).toBe(0);
  });

  it("starts at the limit", async () => {
    expect(await newCount(await setup([]))).toBe(2);
  });

  it("does not count a new card marked Good or Easy, however many there are", async () => {
    expect(await newCount(await setup([{ rating: "good" }, { rating: "easy" }, { rating: "good" }, { rating: "easy" }]))).toBe(2);
  });

  it("counts a new card marked Again or Hard", async () => {
    expect(await newCount(await setup([{ rating: "hard" }]))).toBe(1);
    expect(await newCount(await setup([{ rating: "again" }]))).toBe(1);
    expect(await newCount(await setup([{ rating: "again" }, { rating: "hard" }]))).toBe(0);
  });

  it("counts only the ones that needed learning when the answers are mixed", async () => {
    expect(await newCount(await setup([{ rating: "easy" }, { rating: "hard" }, { rating: "good" }, { rating: "easy" }]))).toBe(1);
  });

  it("goes by the first look only: a later answer to the same card does not count", async () => {
    // Answered Again later, but not as a new card (it was already in learning).
    expect(await newCount(await setup([{ rating: "again", stateBefore: "learning" }, { rating: "hard", stateBefore: "learning" }]))).toBe(2);
  });

  it("only counts today: a hard first look yesterday is forgotten", async () => {
    const yesterday = new Date(Date.now() - 2 * 86_400_000);
    expect(await newCount(await setup([{ rating: "hard", when: yesterday }, { rating: "again" }]))).toBe(1);
  });

  it("shows up as fewer new cards offered in a session, and none once the limit is used by Again and Hard", async () => {
    const c = await setup([{ rating: "easy" }, { rating: "again" }, { rating: "hard" }]);
    const { cards } = await studyFor(c);
    expect(cards.filter((x) => x.state === "new")).toHaveLength(0);
  });

  it("lets a known word through without using up the allowance, so a run of known words keeps going", async () => {
    // Limit 2, five new cards each marked Good: the allowance is untouched, so two more are offered.
    const c = await setup([{ rating: "good" }, { rating: "good" }, { rating: "good" }, { rating: "good" }, { rating: "good" }]);
    const { cards } = await studyFor(c);
    expect(cards.filter((x) => x.state === "new")).toHaveLength(1); // the one new card left (six minus five seen)
    expect(await newCount(c)).toBe(1);
  });
});

describe("a session's cards", () => {
  const MIN = 60_000;
  // Cards (three words, both ways) in the given states, each due that many minutes from now.
  async function user(cards: { state: "review" | "learning" | "new"; dueInMin?: number }[], limit = 0) {
    const me = await scratchUser();
    await db.update(users).set({ dailyNewCardLimit: limit }).where(eq(users.id, me.id));
    const cs = await db.select().from(concepts);
    await db.insert(userCards).values(
      cards.map((c, i) => ({
        userId: me.id,
        conceptId: cs[i % cs.length]!.id,
        fromLanguage: i < cs.length ? "en" : "nl",
        toLanguage: i < cs.length ? "nl" : "en",
        state: c.state,
        difficulty: c.state === "new" ? null : 5,
        stability: c.state === "new" ? null : 5,
        lastReviewedAt: c.state === "new" ? null : new Date(Date.now() - 3 * 86_400_000),
        dueAt: new Date(Date.now() + (c.dueInMin ?? -30) * MIN),
      })),
    );
    return me.cookies;
  }
  type Due = { cards: Card[]; counts: { learning: number; review: number; new: number } };
  const due = async (c: { session: string }) => (await get("/study", c)).json() as Due;
  const fresh = async (c: { session: string }) => (await get("/study/new", c)).json() as { cards: Card[]; more: number };

  it("has every due card, and counts the new ones without sending them", async () => {
    const c = await user(
      [
        { state: "review" }, { state: "review" }, { state: "review" },
        { state: "learning" }, { state: "learning" }, { state: "new" },
      ],
      5,
    );
    const b = await due(c);
    expect(b.cards).toHaveLength(5);
    expect(b.cards.some((x) => x.state === "new")).toBe(false);
    expect(b.counts).toEqual({ learning: 2, review: 3, new: 1 });
    expect((await fresh(c)).cards).toHaveLength(1);
  });

  it("leaves out cards that are not due yet", async () => {
    const c = await user([{ state: "review", dueInMin: -30 }, { state: "learning", dueInMin: 5 }]);
    const b = await due(c);
    expect(b.counts).toEqual({ learning: 0, review: 1, new: 0 });
    expect(b.cards.map((x) => x.state)).toEqual(["review"]);
  });

  it("drops cards as they are answered, whatever the answer", async () => {
    const c = await user([
      { state: "review" }, { state: "review" }, { state: "learning" }, { state: "learning" },
    ]);
    const [a, b, d, e] = (await due(c)).cards;
    expect((await review(a!.id, "good", {}, c)).statusCode).toBe(200);
    expect((await due(c)).cards).toHaveLength(3);
    expect((await review(b!.id, "hard", {}, c)).statusCode).toBe(200);
    expect((await review(d!.id, "easy", {}, c)).statusCode).toBe(200);
    expect((await review(e!.id, "good", {}, c)).statusCode).toBe(200);
    expect((await due(c)).cards).toEqual([]);
  });

  it("brings another new card for one marked Good, which does not use the limit up", async () => {
    const c = await user([{ state: "new" }, { state: "new" }, { state: "new" }], 1);
    const start = await fresh(c);
    expect(start.cards).toHaveLength(1);
    expect(start.more).toBe(2);
    expect((await review(start.cards[0]!.id, "good", {}, c)).statusCode).toBe(200);
    // The known word did not use the limit, so another is offered in its place.
    const next = await fresh(c);
    expect(next.cards).toHaveLength(1);
    expect(next.cards[0]!.id).not.toBe(start.cards[0]!.id);
    expect(next.more).toBe(1);
  });
});
