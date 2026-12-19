import { useEffect, useRef } from "react";

// Shown in place of the pages that add words (the packs, a pack, and all the words) until it is dismissed, once per account: what adding words
// does. Nothing else on the page is available until then, and it ends with a button, so it is plain
// how to get past it.
export function AddWordsIntro({ onDismiss }: { onDismiss: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  return (
    <section className="add-intro" aria-labelledby="add-intro-title">
      <h1 id="add-intro-title">Welcome to your word deck!</h1>
      <p>
        Every word you add to your deck becomes <strong>two cards</strong>, one for each direction:
      </p>
      <ul>
        <li>
          The <strong>forward direction</strong> tests your ability to produce a word on command.
        </li>
        <li>
          The <strong>reverse direction</strong> tests your ability to recognize a word when you see it.
        </li>
      </ul>
      <p>
        The two cards are treated as <strong>completely independent</strong> flashcards, each with its own schedule.
      </p>
      <button ref={button} type="button" className="primary" onClick={onDismiss}>
        Got it
      </button>
    </section>
  );
}
