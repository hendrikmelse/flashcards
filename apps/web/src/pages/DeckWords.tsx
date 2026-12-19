import { useEffect, useState } from "react";
import type { EntryView } from "@flashcards/shared";
import { useAddConcept, useConceptSearch } from "../api/packs";
import { ConceptDialog } from "../components/CardDialog";
import { ConceptRow } from "../components/ConceptRow";
import { useActiveLanguages } from "../hooks/useActiveLanguages";
import { usePageTitle } from "../hooks/usePageTitle";
import { DeckCards } from "./DeckCards";
import { useDeck, type Scope } from "./deckContext";

const SCOPES: { value: Scope; label: string }[] = [
  { value: "deck", label: "My words" },
  { value: "all", label: "All words" },
];

// The Words view: the words in the deck (as the cards they are, to filter and sort), or every word
// there is (to search and add, with the ones already in the deck marked).
export function DeckWords() {
  usePageTitle("My deck");
  const { query, scope, setScope } = useDeck();
  return (
    <>
      <div className="search-options">
        <div className="toggle" role="group" aria-label="Show words">
          {SCOPES.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {scope === "deck" ? <DeckCards query={query} /> : <WordResults query={query} />}
    </>
  );
}

// Every word, a page at a time: the best matches for what is in the search box, or alphabetical
// when it is empty.
function WordResults({ query }: { query: string }) {
  const { direction } = useActiveLanguages();
  // Starts from the typed text, so a remembered search shows its results straight away.
  const [term, setTerm] = useState(query.trim());
  const found = useConceptSearch(term, direction);
  const addConcept = useAddConcept();
  // The word being looked at as a card, if any.
  const [open, setOpen] = useState<{ conceptId: string; entries: EntryView[] } | null>(null);

  // Look up words once typing pauses.
  useEffect(() => {
    const id = setTimeout(() => setTerm(query.trim()), 250);
    return () => clearTimeout(id);
  }, [query]);

  // Refetching after an add can overlap pages, so drop repeats.
  const rows = [...new Map((found.data?.pages ?? []).flatMap((p) => p.concepts).map((c) => [c.conceptId, c])).values()];

  return (
    <>
      {found.isError && <p className="status error">Could not search for words.</p>}
      {found.isPending && <p className="status">Loading…</p>}
      {found.data && term === query.trim() && rows.length === 0 && (
        <p className="empty">{term === "" ? "There are no words yet." : `No words match “${term}”.`}</p>
      )}
      {rows.length > 0 && (
        <ul className="concept-list">
          {rows.map((c) => {
            return (
              <ConceptRow
                key={c.conceptId}
                entries={c.entries}
                from={direction.from}
                to={direction.to}
                inDeck={c.inDeck}
                adding={addConcept.isPending && addConcept.variables === c.conceptId}
                disabled={addConcept.isPending}
                onAdd={() => addConcept.mutate(c.conceptId)}
                onOpen={() => setOpen({ conceptId: c.conceptId, entries: c.entries })}
              />
            );
          })}
        </ul>
      )}
      {found.hasNextPage && (
        <button
          className="secondary more"
          onClick={() => found.fetchNextPage()}
          disabled={found.isFetchingNextPage}
          aria-busy={found.isFetchingNextPage}
        >
          {/* The label stays (hidden) so the button keeps its width under the spinner. */}
          <span style={found.isFetchingNextPage ? { visibility: "hidden" } : undefined}>
            Load more matches
          </span>
          {found.isFetchingNextPage && <span className="spinner" aria-hidden="true" />}
        </button>
      )}
      {addConcept.isError && (
        <p role="alert" className="form-error">
          Could not add that word. Please try again.
        </p>
      )}
      {open && <ConceptDialog conceptId={open.conceptId} entries={open.entries} onClose={() => setOpen(null)} />}
    </>
  );
}
