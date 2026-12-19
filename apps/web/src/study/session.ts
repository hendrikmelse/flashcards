import { BACKLOG_LIMIT, interleaveNew, seededRandom, type Rating, type StudyCardView } from "@flashcards/shared";

// The client-side model of one study session. The server schedules each answer (POST /reviews, sent
// in the background; see outbox.ts); this decides what to show next, without waiting for it. A card answered
// "Again" goes back into the queue 10 to 15 cards later. A card answered Hard or Good
// that is still being learned leaves the session, and is offered again, by the server, once it is
// due. The session ends when the queue is empty.
//
// A session starts with every card that is due, all at once, and the new cards for today (the
// server's daily limit decides how many). The new cards are not put in the queue straight away: they
// are held back while more than BACKLOG_LIMIT due cards are left, so a big backlog gets cleared
// first, and then mixed in from the front of the queue, one new card to every 1 to 3 others. A new
// card answered Good or Easy on its first look does not use up the daily limit, so another new card
// is fetched to take its place (if there is one).

/** An "Again" card returns after at least this many other cards. */
const AGAIN_MIN_GAP = 10;
/** ... and after at most this many. */
const AGAIN_MAX_GAP = 15;

/**
 * How many cards to show before an "Again" card returns: 10 to 15, whatever the length of the queue,
 * so it comes back soon enough to be remembered. With fewer cards than that left it returns after
 * all of them. `random` is in [0, 1).
 */
export function againPosition(queueLength: number, random: number): number {
  const gap = AGAIN_MIN_GAP + Math.floor(random * (AGAIN_MAX_GAP - AGAIN_MIN_GAP + 1));
  return Math.min(queueLength, gap);
}

/** Puts an "Again" card back into a queue, a few cards later. */
function insertAgain(queue: StudyCardView[], card: StudyCardView, random: number): StudyCardView[] {
  const at = againPosition(queue.length, random);
  return [...queue.slice(0, at), card, ...queue.slice(at)];
}

export interface SessionStats {
  reviewed: number;
  again: number;
  hard: number;
  good: number;
  easy: number;
}

/**
 * The answer just given, kept so that it can be taken back: only the latest one. What the answer
 * changed that is simply put back is in `before`; the rest (the queue) is worked out again when it is undone.
 */
export interface LastAnswer {
  /** The card as it was shown, before the answer. */
  card: StudyCardView;
  /** The id the answer was sent with, which is how the server finds it to undo. */
  clientReviewId: string;
  rating: Rating;
  /** The card had been answered before in this session (a missed card that came back). */
  wasHandled: boolean;
  /** The answer made room for another new card (see `unlocked`). */
  madeRoom: boolean;
  before: Pick<SessionState, "stats" | "lastAgainId">;
}

export interface SessionState {
  queue: StudyCardView[];
  current: StudyCardView | null;
  revealed: boolean;
  /** Ids answered at least once this session; never re-added from server data. */
  handled: string[];
  stats: SessionStats;
  /** The session's cards have arrived. */
  loaded: boolean;
  fetchError: boolean;
  /** The card just answered "Again", so we can tell when it is about to come straight back. */
  lastAgainId: string | null;
  /** The current card is the one just missed; show a pause before it instead of the card. */
  repeatNotice: boolean;
  /** The user ended the session early; what is left of the queue is not studied. */
  ended: boolean;
  /** New cards that have arrived but are not in the queue yet: they wait for the backlog to clear. */
  held: StudyCardView[];
  /** New cards the server has beyond those that have arrived (see StudyNewResponse.more). */
  newMore: number;
  /**
   * How many of those the answers so far have made room for: a new card answered Good or Easy on its
   * first look does not use the daily limit up, so another new card will take its place. They are
   * fetched when no new card is left to come, and are counted among the cards left in the meantime.
   */
  unlocked: number;
  /** The latest answer, while it can still be undone. */
  lastAnswer: LastAnswer | null;
}

export const initialState: SessionState = {
  queue: [],
  current: null,
  revealed: false,
  handled: [],
  stats: { reviewed: 0, again: 0, hard: 0, good: 0, easy: 0 },
  loaded: false,
  fetchError: false,
  lastAgainId: null,
  repeatNotice: false,
  ended: false,
  held: [],
  newMore: 0,
  unlocked: 0,
  lastAnswer: null,
};

export type Action =
  /** The session's cards: everything that is due, and the new cards for today. */
  | { type: "fetched"; cards: StudyCardView[]; newCards: StudyCardView[]; newMore: number; random?: number }
  /** More new cards, which known words made room for. */
  | { type: "newFetched"; cards: StudyCardView[]; more: number; random?: number }
  /** Begin a new session, with whatever has come due since the last one. */
  | { type: "restart" }
  /** The server took the latest answer back: show that card again, as it was. */
  | { type: "undone" }
  /** The latest answer can no longer be undone (the server refused). */
  | { type: "undoExpired"; clientReviewId?: string }
  | { type: "fetchFailed" }
  | { type: "retryFetch" }
  | { type: "pick" }
  | { type: "reveal" }
  | { type: "acknowledgeRepeat" }
  | { type: "end" }
  /** The answers cannot be saved for now, so the next cards cannot be asked for: if none is left, the session is over. */
  | { type: "saveStalled" }
  /** `random` in [0, 1) is the jitter for where an "Again" card returns. */
  | { type: "answered"; rating: Rating; random: number; clientReviewId?: string };

export function reducer(state: SessionState, action: Action): SessionState {
  switch (action.type) {
    case "fetched":
      return release(
        {
          ...state,
          fetchError: false,
          loaded: true,
          queue: [...state.queue, ...action.cards.filter((c) => !isKnown(state, c.id))],
          held: action.newCards.filter((c) => !isKnown(state, c.id)),
          newMore: action.newMore,
          unlocked: 0,
        },
        action.random ?? 0,
      );

    case "newFetched":
      // Dedupe when the response is applied (not when it was requested), so a slow response cannot
      // resurrect cards answered in the meantime.
      return release(
        {
          ...state,
          fetchError: false,
          held: [...state.held, ...action.cards.filter((c) => !isKnown(state, c.id))],
          newMore: action.more,
          unlocked: 0,
        },
        action.random ?? 0,
      );

    case "fetchFailed":
      return { ...state, fetchError: true };

    case "restart":
      return initialState;

    case "retryFetch":
      return { ...state, fetchError: false };

    case "pick": {
      if (state.current) return state;
      const [next, ...rest] = state.queue;
      if (!next) return state; // nothing to show: the caller fetches more, or the session is over
      return {
        ...state,
        current: next,
        revealed: false,
        repeatNotice: next.id === state.lastAgainId,
        queue: rest,
      };
    }

    case "reveal":
      return state.current && !state.revealed && !state.repeatNotice
        ? { ...state, revealed: true }
        : state;

    case "acknowledgeRepeat":
      return state.repeatNotice ? { ...state, repeatNotice: false } : state;

    case "end":
      return state.ended ? state : { ...state, ended: true, lastAnswer: null };

    case "saveStalled":
      return state.queue.length === 0 && state.held.length === 0 && !state.current && !state.ended ? { ...state, ended: true, lastAnswer: null } : state;

    case "undoExpired":
      // A late timer for an answer that has since been replaced must not take the newer one away.
      return state.lastAnswer && (!action.clientReviewId || state.lastAnswer.clientReviewId === action.clientReviewId)
        ? { ...state, lastAnswer: null }
        : state;

    case "undone": {
      const last = state.lastAnswer;
      if (!last || state.ended) return state;
      const id = last.card.id;
      // The card may have been put back in the queue (missed): take it out,
      // and if another card is showing already, it goes back to the front of the queue.
      const rest = state.queue.filter((c) => c.id !== id);
      const queue = state.current && state.current.id !== id ? [state.current, ...rest] : rest;
      return {
        ...state,
        current: last.card,
        revealed: true, // so it can be rated again straight away
        repeatNotice: false,
        queue,
        handled: last.wasHandled ? state.handled : state.handled.filter((h) => h !== id),
        stats: last.before.stats,
        lastAgainId: last.before.lastAgainId,
        // Room made for another new card is taken back, unless that card has arrived already (then
        // `unlocked` was reset when it did).
        unlocked: last.madeRoom ? Math.max(0, state.unlocked - 1) : state.unlocked,
        lastAnswer: null,
      };
    }

    case "answered": {
      const card = state.current;
      if (!card) return state;
      const { rating, random } = action;

      // A missed card is always still being learned (or learned again, if it was known), so it comes
      // back later in this same session. The server's answer is not needed to know that.
      const missed = rating === "again";
      const returning: StudyCardView = { ...card, state: card.state === "review" ? "relearning" : "learning" };
      // A new card that is already known does not use up the daily limit, so another one follows it.
      const makesRoom =
        card.state === "new" && (rating === "good" || rating === "easy") && state.unlocked < state.newMore;

      return release({
        ...state,
        lastAnswer: action.clientReviewId
          ? {
              card,
              clientReviewId: action.clientReviewId,
              rating,
              wasHandled: state.handled.includes(card.id),
              madeRoom: makesRoom,
              before: { stats: state.stats, lastAgainId: state.lastAgainId },
            }
          : null,
        current: null,
        revealed: false,
        repeatNotice: false,
        lastAgainId: missed ? card.id : null,
        queue: missed ? insertAgain(state.queue, returning, random) : state.queue,
        handled: state.handled.includes(card.id) ? state.handled : [...state.handled, card.id],
        unlocked: makesRoom ? state.unlocked + 1 : state.unlocked,
        stats: {
          ...state.stats,
          reviewed: state.stats.reviewed + 1,
          [rating]: state.stats[rating] + 1,
        },
      }, random);
    }
  }
}

/** Whether a card is already in the session: answered, in the queue, on screen, or waiting. */
function isKnown(state: SessionState, id: string): boolean {
  return (
    state.handled.includes(id) ||
    state.queue.some((c) => c.id === id) ||
    state.held.some((c) => c.id === id) ||
    state.current?.id === id
  );
}

/** The cards left that are due: all but the new ones that have not been looked at yet. */
function dueLeft(state: SessionState): number {
  return (
    state.queue.filter((c) => c.state !== "new").length + (state.current && state.current.state !== "new" ? 1 : 0)
  );
}

/**
 * Lets the held new cards into the queue once the backlog is cleared, that is, once no more than
 * BACKLOG_LIMIT due cards are left. They go in from the front of the queue (see interleaveNew), and
 * not first if the session is under way. `random` is in [0, 1).
 */
function release(state: SessionState, random: number): SessionState {
  if (state.held.length === 0 || dueLeft(state) > BACKLOG_LIMIT) return state;
  const underway = state.current !== null || state.handled.length > 0;
  const queue = interleaveNew(state.held, state.queue, seededRandom(Math.floor(random * 2 ** 32)), {
    othersFirst: underway,
  });
  return { ...state, queue, held: [] };
}

/**
 * New cards that known words made room for are waiting to be fetched, and none is left to come (in
 * the queue, on screen, or held): time to ask for them, so they arrive in one request.
 */
export function wantsNewCards(state: SessionState): boolean {
  return (
    state.loaded &&
    !state.ended &&
    state.unlocked > 0 &&
    state.held.length === 0 &&
    state.current?.state !== "new" &&
    !state.queue.some((c) => c.state === "new")
  );
}

export type Phase = "loading" | "card" | "done" | "error";

export function phaseOf(state: SessionState): Phase {
  if (state.ended) return "done"; // ended early: show how it went, whatever is left
  if (state.current) return "card";
  if (state.fetchError) return "error";
  if (!state.loaded) return "loading";
  if (state.queue.length === 0 && state.held.length === 0 && state.unlocked === 0) return "done";
  return "loading";
}

/**
 * Cards still to be shown in this session, including the current one: the queue, the new cards held
 * back, and the new cards that known words have made room for, which are fetched when none is left
 * to come. Without the last, the number would count down on words that do not use up the daily
 * limit, only to jump back up later.
 */
export function remaining(state: SessionState): number {
  return state.queue.length + (state.current ? 1 : 0) + state.held.length + state.unlocked;
}
