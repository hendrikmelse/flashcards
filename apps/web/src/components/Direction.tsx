// "English → Nederlands": the direction a card is studied in. The arrow is a drawing, not the → character,
// because a character is taken from whichever font the device has for it, and on some phones that font
// sits the arrow higher or lower than the words. A drawing is centred on the words the same everywhere.
// Screen readers get "English to Nederlands".
export function Direction({ from, to }: { from: string; to: string }) {
  return (
    <span className="direction">
      <span className="visually-hidden">
        {from} to {to}
      </span>
      <span className="direction-visual" aria-hidden="true">
        {from}
        <svg viewBox="0 0 16 16" focusable="false">
          <path
            d="M2.5 8h10.5M9 4l4 4-4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {to}
      </span>
    </span>
  );
}
