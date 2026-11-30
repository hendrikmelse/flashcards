import { ApiError } from "../api/client";

// The answers given in a session that have not reached the server yet. The next card is shown as soon
// as an answer is given; the answer itself is sent in the background, one at a time and in the order
// given, so that two answers to the same card (a missed card that came back) cannot overtake each other.
//
// An answer that cannot be sent because of a problem that may pass (no connection, a server error) is
// sent again by itself, after a growing pause, and at once when the browser says it is back online or
// the tab is shown again. The ones behind it wait. Sending it again uses the same id, so one that did
// get through the first time is not applied twice. An answer the server refuses for good (the card is
// gone, say) is dropped, so it cannot hold up the rest.

/** The pauses before the 1st, 2nd, 3rd... new attempt; the last one is used from then on. */
const RETRY_AFTER_MS = [1000, 2000, 5000, 15000];
/** After this many attempts in a row have failed, it is worth telling the user. */
const TROUBLE_AFTER = 3;

export interface OutboxStatus {
  /** Answers waiting or on their way (also one that is waiting for a new attempt). */
  pending: number;
  /** Several attempts in a row have failed: not just a blip. The answers are kept and sent when it passes. */
  trouble: boolean;
  /** Answers the server refused for good, so they are not saved. */
  dropped: number;
}

/**
 * Whether the server refusing an answer is final. Anything that is not a refusal of this answer
 * (no connection, a server error, too many requests) may pass; being signed out (401) too, since the
 * answers are kept for when the user is signed in again.
 */
export function answerRefused(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 408, 429].includes(error.status)
  );
}

export class ReviewOutbox<T extends { clientReviewId: string }> {
  private queue: T[] = [];
  private sending: { item: T; done: Promise<void> } | null = null;
  /** Attempts in a row that have failed. */
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dropped = 0;
  /** `retry()` was called while an attempt was on its way. */
  private retryAtOnce = false;
  /** How many times each answer in the queue has been sent. */
  private attempts = new Map<string, number>();
  private waiting: ((emptied: boolean) => void)[] = [];
  private listeners = new Set<() => void>();
  private snapshot: OutboxStatus = { pending: 0, trouble: false, dropped: 0 };

  constructor(
    private send: (item: T) => Promise<unknown>,
    private refused: (error: unknown) => boolean = answerRefused,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A new object whenever something changed, as useSyncExternalStore wants. */
  getSnapshot = (): OutboxStatus => this.snapshot;

  add(item: T): void {
    this.queue.push(item);
    this.changed();
    this.run();
  }

  /**
   * Tries again now, instead of when the pause is over. If an attempt is on its way, it may have been
   * made under conditions that have changed (the user was signed out, and signed in again since): if
   * it fails, the next attempt follows at once.
   */
  retry(): void {
    if (this.sending) {
      this.retryAtOnce = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.run();
  }

  /**
   * Takes an answer back (the user pressed Undo). `askServer` undoes it on the server, and throws if that
   * did not work; it is only called when the server may have the answer:
   * - never tried: nothing was sent, so the answer is just dropped;
   * - on its way: waits to see how that ends, then goes on as for the next two;
   * - tried and failed: the server may have got it all the same (the reply was lost), so it is taken out
   *   of the queue, so no new attempt can overtake the undo, and the server is asked. If that does not
   *   work, it is put back and this throws;
   * - sent: the server is asked.
   */
  async takeBack(clientReviewId: string, askServer: () => Promise<void>): Promise<void> {
    if (this.sending?.item.clientReviewId === clientReviewId) await this.sending.done;
    const at = this.queue.findIndex((i) => i.clientReviewId === clientReviewId);
    if (at === -1) return askServer();
    const taken = this.remove(at);
    if (taken.attempts === 0) return;
    try {
      await askServer();
    } catch (error) {
      this.restore(at, taken);
      throw error;
    }
  }

  /**
   * Resolves once everything given so far has been sent: true. If it is not going well (see `trouble`)
   * it does not wait for that to pass but resolves false, with answers still unsent.
   */
  drained(): Promise<boolean> {
    if (this.queue.length === 0) return Promise.resolve(true);
    if (this.failures >= TROUBLE_AFTER) return Promise.resolve(false);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private remove(at: number): { item: T; attempts: number } {
    const [item] = this.queue.splice(at, 1) as [T];
    const attempts = this.attempts.get(item.clientReviewId) ?? 0;
    this.attempts.delete(item.clientReviewId);
    if (at === 0) {
      // What was failing is gone; the next answer is a fresh start.
      this.failures = 0;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    }
    this.changed();
    this.run();
    return { item, attempts };
  }

  private restore(at: number, taken: { item: T; attempts: number }): void {
    this.queue.splice(Math.min(at, this.queue.length), 0, taken.item);
    this.attempts.set(taken.item.clientReviewId, taken.attempts);
    this.changed();
    this.run();
  }

  private run(): void {
    if (this.sending || this.timer) return;
    const item = this.queue[0];
    if (!item) return;
    this.attempts.set(item.clientReviewId, (this.attempts.get(item.clientReviewId) ?? 0) + 1);
    const done = this.send(item).then(
      () => {
        this.queue.shift();
        this.attempts.delete(item.clientReviewId);
        this.failures = 0;
        this.retryAtOnce = false;
      },
      (error) => {
        if (this.refused(error)) {
          this.queue.shift();
          this.attempts.delete(item.clientReviewId);
          this.dropped++;
          this.failures = 0;
          this.retryAtOnce = false;
        } else if (this.retryAtOnce) {
          this.retryAtOnce = false;
          this.failures++; // and no pause: run() below sends it again
        } else {
          this.failures++;
          const pause = RETRY_AFTER_MS[Math.min(this.failures, RETRY_AFTER_MS.length) - 1]!;
          this.timer = setTimeout(() => {
            this.timer = null;
            this.run();
          }, pause);
        }
      },
    );
    this.sending = { item, done };
    void done.then(() => {
      this.sending = null;
      this.changed();
      this.run();
    });
  }

  private changed(): void {
    const trouble = this.queue.length > 0 && this.failures >= TROUBLE_AFTER;
    this.snapshot = { pending: this.queue.length, trouble, dropped: this.dropped };
    if (this.queue.length === 0 || trouble) {
      const emptied = this.queue.length === 0;
      this.waiting.splice(0).forEach((resolve) => resolve(emptied));
    }
    this.listeners.forEach((l) => l());
  }
}
