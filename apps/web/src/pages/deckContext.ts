import { useOutletContext } from "react-router";

/** Which words the Words view lists: the ones in the deck, or all of them. */
export type Scope = "deck" | "all";

/** What the deck page shares with the view in it: the search text, and which words are listed. */
export type DeckContext = {
  query: string;
  scope: Scope;
  setScope: (scope: Scope) => void;
};

export const useDeck = () => useOutletContext<DeckContext>();
