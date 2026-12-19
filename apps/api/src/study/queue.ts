import { and, asc, count, eq, exists, getTableColumns, gte, inArray, isNull, lte, not, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { EntryView } from "@flashcards/shared";
import { loadEntries, loadSentences, sentencesOf } from "../content/queries.js";
import { reviewLogs, userCards, users } from "../db/schema.js";
import type { Db } from "../db/types.js";
import type { Scheduler } from "../srs/engine.js";
import { endOfTomorrow, studyDayStart } from "./day.js";
import { pickNew } from "./order.js";
import { inPair, inScope, pairOf } from "./scope.js";

// The other direction of a card's word: once to see whether it is known, once whether it was studied
// today or is in the session.
const reverse = alias(userCards, "reverse");
const otherWay = alias(userCards, "other_way");

interface StudyCard {
  id: string;
  conceptId: string;
  fromLanguage: string;
  toLanguage: string;
  state: string;
  dueAt: Date;
  front: EntryView[];
  back: EntryView[];
  sentences: { front: string[][]; back: string[][] };
}

export type StudyCounts ={ learning: number; review: number; new: number };

export interface DueCards {
  now: Date;
  counts: StudyCounts;
  /** Every card that is due, most likely forgotten first. */
  cards: StudyCard[];
  /** The user has never answered a card, in any language pair. */
  firstSession: boolean;
}

export interface NewCards {
  /** New cards, in the order they should come. */
  cards: StudyCard[];
  /** New cards in the deck beyond these. */
  more: number;
}

// What to study: a scope (a language pair, or one direction of it; with neither, every deck).
type Options = {
  pair?: string | undefined;
};

// The conditions that define what is studyable now, and how many of each kind.
//
// Each language pair is a deck of its own: its daily new-card limit is worked out from that
// pair's reviews only, so studying one pair never uses up another. (Asking about no pair at all
// covers every deck as one.)
//
// Nothing is held back between sessions, and nothing is offered early: a card is studyable once it
// is due, and not before.
async function prepare(db: Db, userId: string, opts: Options, now: Date) {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new Error("User not found");

  // The reviews of this deck: those of cards in the pair (all of them when there is no pair).
  const pair = pairOf(opts);
  // An answer that was undone is as if it had not been given: it uses none of the day's new-card limit.
  const deckReviews = and(eq(reviewLogs.userId, userId), isNull(reviewLogs.undoneAt), pair ? inPair(userCards, pair) : undefined);

  const mine = and(eq(userCards.userId, userId), inScope(userCards, opts));
  const learningDue = and(
    mine,
    inArray(userCards.state, ["learning", "relearning"]),
    lte(userCards.dueAt, now),
  );
  const reviewDue = and(mine, eq(userCards.state, "review"), lte(userCards.dueAt, now));
  const dayStart = studyDayStart(now, user.timezone);
  const isNew = and(mine, eq(userCards.state, "new"));

  // The daily new-card limit is per language pair, not per direction: it counts the cards the
  // user saw for the first time in the pair since the study day began and had to learn. A new card marked
  // Good or Easy on that first look is a word they already know, so it is free: only Again
  // and Hard count. (It is the first answer that decides; later ones are not first looks.)
  const [{ n: introducedToday } = { n: 0 }] = await db
    .select({ n: count() })
    .from(reviewLogs)
    .innerJoin(userCards, eq(userCards.id, reviewLogs.userCardId))
    .where(
      and(
        deckReviews,
        eq(reviewLogs.stateBefore, "new"),
        inArray(reviewLogs.rating, ["again", "hard"]),
        gte(reviewLogs.reviewedAt, dayStart),
      ),
    );
  const newAllowed = Math.max(0, user.dailyNewCardLimit - introducedToday);

  const countWhere = async (where: ReturnType<typeof and>) => {
    const [row] = await db.select({ n: count() }).from(userCards).where(where);
    return row?.n ?? 0;
  };
  const newInDeck = await countWhere(isNew);
  const counts: StudyCounts = {
    learning: await countWhere(learningDue),
    review: await countWhere(reviewDue),
    new: Math.min(newAllowed, newInDeck),
  };
  return {
    learningDue,
    reviewDue,
    isNew,
    dayStart,
    counts,
    // There are new cards, but today's allowance of them has been used up (or is nothing).
    newLimitReached: newAllowed === 0 && newInDeck > 0,
    newInDeck,
    mine,
    countWhere,
    user,
  };
}

/** How many cards of each kind a session would offer, without loading any cards. */
export async function getStudyCounts(
  db: Db,
  userId: string,
  opts: Pick<Options, "pair">,
  now: Date,
): Promise<{
  now: Date;
  counts: StudyCounts;
  newLimitReached: boolean;
  tomorrow: number;
}> {
  const { counts, newLimitReached, mine, countWhere, isNew, user } = await prepare(db, userId, opts, now);

  // What will be waiting by the end of tomorrow's study day: everything due by then, plus
  // the new cards tomorrow's daily limit (which starts afresh) will let in.
  const end = endOfTomorrow(now, user.timezone);
  const dueByTomorrow =
    (await countWhere(
      and(
        mine,
        inArray(userCards.state, ["learning", "relearning"]),
        lte(userCards.dueAt, end),
      ),
    )) + (await countWhere(and(mine, eq(userCards.state, "review"), lte(userCards.dueAt, end))));
  const newTomorrow = Math.min(user.dailyNewCardLimit, await countWhere(isNew));

  return { now, counts, newLimitReached, tomorrow: dueByTomorrow + newTomorrow };
}

/** What the first look at a card needs: its words on both sides, and the example sentences. */
async function toStudyCards(db: Db, rows: (typeof userCards.$inferSelect)[]): Promise<StudyCard[]> {
  const conceptIds = [...new Set(rows.map((r) => r.conceptId))];
  const languages = [...new Set(rows.flatMap((r) => [r.fromLanguage, r.toLanguage]))];
  const entryMap = await loadEntries(db, conceptIds, languages);
  const sentenceMap = await loadSentences(db, conceptIds, languages);

  return rows.map((r): StudyCard => {
    const es = entryMap.get(r.conceptId) ?? [];
    const front = es.filter((e) => e.language === r.fromLanguage);
    const back = es.filter((e) => e.language === r.toLanguage);
    return {
      id: r.id,
      conceptId: r.conceptId,
      fromLanguage: r.fromLanguage,
      toLanguage: r.toLanguage,
      state: r.state,
      dueAt: r.dueAt,
      front,
      back,
      sentences: {
        front: sentencesOf(sentenceMap, r.conceptId, front),
        back: sentencesOf(sentenceMap, r.conceptId, back),
      },
    };
  });
}

/**
 * Every card that is due, learning cards and reviews alike, by how likely the user is to have
 * forgotten it, most likely first, so what is left at the end of a session is what they probably
 * know. The new cards come separately (see getNewCards), and the session decides where they go.
 */
export async function getDueCards(
  db: Db,
  userId: string,
  opts: Options,
  now: Date,
  scheduler: Scheduler,
): Promise<DueCards> {
  const { learningDue, reviewDue, counts } = await prepare(db, userId, opts, now);

  const due = await db.select().from(userCards).where(or(learningDue, reviewDue));
  const ranked = due
    .map((card) => ({ card, recall: scheduler.retrievability(card, now) }))
    .sort(
      (a, b) =>
        a.recall - b.recall ||
        a.card.dueAt.getTime() - b.card.dueAt.getTime() ||
        a.card.id.localeCompare(b.card.id),
    )
    .map((x) => x.card);

  const [answered] = await db
    .select({ one: sql`1` })
    .from(reviewLogs)
    .where(and(eq(reviewLogs.userId, userId), isNull(reviewLogs.undoneAt)))
    .limit(1);

  return { now, counts, cards: await toStudyCards(db, ranked), firstSession: !answered };
}

/**
 * New cards, in the order they should come: up to `limit` of them (by default, what today's daily
 * limit allows). The order is the order
 * they were added in, except that a card whose reverse (same word, other direction) is known comes
 * first, and one whose reverse is due or was studied today comes after all the others.
 */
export async function getNewCards(
  db: Db,
  userId: string,
  opts: Options & { limit?: number | undefined },
  now: Date,
): Promise<NewCards> {
  const { isNew, dayStart, counts } = await prepare(db, userId, opts, now);
  const wanted = opts.limit ?? counts.new;

  // A new card is held back, after all the other new cards, when its word's other direction is due or
  // was studied today, in any way (an answer that was undone does not count). Seeing a word both ways
  // on one day is not much of a test of either, the second look being the first one again. It is still
  // offered when there is nothing else new to show.
  const reverseHeld = exists(
    db
      .select({ one: sql`1` })
      .from(otherWay)
      .where(
        and(
          eq(otherWay.userId, userCards.userId),
          eq(otherWay.conceptId, userCards.conceptId),
          eq(otherWay.fromLanguage, userCards.toLanguage),
          eq(otherWay.toLanguage, userCards.fromLanguage),
          or(
            and(not(eq(otherWay.state, "new")), lte(otherWay.dueAt, now)),
            exists(
              db
                .select({ one: sql`1` })
                .from(reviewLogs)
                .where(
                  and(
                    eq(reviewLogs.userCardId, otherWay.id),
                    isNull(reviewLogs.undoneAt),
                    gte(reviewLogs.reviewedAt, dayStart),
                  ),
                ),
            ),
          ),
        ),
      ),
  );
  // Otherwise a new card whose reverse (same word, other direction) is in review, or relearning
  // after a lapse, comes before other new cards: you have known the word one way, so
  // learn it the other way now. A reverse still in its first learning steps doesn't count.
  const reverseKnown = exists(
    db
      .select({ one: sql`1` })
      .from(reverse)
      .where(
        and(
          eq(reverse.userId, userCards.userId),
          eq(reverse.conceptId, userCards.conceptId),
          eq(reverse.fromLanguage, userCards.toLanguage),
          eq(reverse.toLanguage, userCards.fromLanguage),
          inArray(reverse.state, ["review", "relearning"]),
        ),
      ),
  );
  // More than are needed are loaded, so that when a word has both of its directions among the first
  // few, there are other words to choose instead (see pickNew).
  const candidates =
    wanted > 0
      ? await db
          .select({ ...getTableColumns(userCards), held: sql<boolean>`${reverseHeld}` })
          .from(userCards)
          .where(isNew)
          .orderBy(
            // Last: cards whose reverse is due or was studied today. First: cards whose reverse is known.
            sql`(case when ${reverseHeld} then 2 when ${reverseKnown} then 0 else 1 end)`,
            asc(userCards.addedAt),
            asc(userCards.sortKey),
            asc(userCards.id),
          )
          .limit(wanted * 2)
      : [];
  const picked = pickNew(candidates, wanted);

  const [{ n: left } = { n: 0 }] = await db.select({ n: count() }).from(userCards).where(isNew);
  return { cards: await toStudyCards(db, picked), more: Math.max(0, left - picked.length) };
}
