import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { PACK_CATEGORIES, PACK_CATEGORY_LABELS, type PackCategory } from "@flashcards/shared";
import { usePacks } from "../api/packs";
import { useActiveLanguages } from "../hooks/useActiveLanguages";
import { usePageTitle } from "../hooks/usePageTitle";
import { PackRequest } from "../components/PackRequest";
import { SearchIcon } from "../components/icons";
import { isOneOf, useRemembered } from "../hooks/useRemembered";
import { useDeck } from "./deckContext";

type CategoryFilter = PackCategory | "all";

/** Which packs to list: the ones entirely in the deck, or all of them. */
type PackScope = "mine" | "all";
const PACK_SCOPES: { value: PackScope; label: string }[] = [
  { value: "mine", label: "My packs" },
  { value: "all", label: "All packs" },
];

/** How long the All button flashes, which the animation in the stylesheet fits (three pulses). */
const FLASH_MS = 1500;

// The Packs view: the packs there are, narrowed by the search above the deck, by category, and by
// whether they are entirely in the deck.
export function DeckPacks() {
  usePageTitle("My deck");
  const { direction } = useActiveLanguages();
  const { query } = useDeck();
  const packs = usePacks(direction);
  // The filters are remembered, so leaving the page and coming back finds them as they were.
  const [scope, setScope] = useRemembered<PackScope>("packs:scope", "all", isOneOf("mine", "all"));
  const [category, setCategory] = useRemembered<CategoryFilter>(
    "packs:category",
    "all",
    isOneOf("all", ...PACK_CATEGORIES),
  );
  // A link can ask for all the packs (the empty deck's "Browse packs"), whatever was chosen before.
  const asked = (useLocation().state as { packScope?: string } | null)?.packScope;
  useEffect(() => {
    if (asked === "all") setScope("all");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);

  // The categories there are, so ones with no packs at all are not offered: they stay on offer
  // while a search finds nothing in them, so the buttons do not come and go as you type.
  const everyCategory = new Set((packs.data ?? []).map((p) => p.category));
  const categories = PACK_CATEGORIES.filter((c) => everyCategory.has(c));
  // How many packs the search finds in each category (and in all of them), counted the way the list
  // is, so each count is how many packs choosing that category would show.
  const found = matchPacks(packs.data ?? [], query, scope);
  const perCategory = new Map<PackCategory, number>();
  for (const p of found) perCategory.set(p.category, (perCategory.get(p.category) ?? 0) + 1);

  // A search that finds nothing in the category chosen, but does in others: the list looks empty
  // for no reason a glance can tell, so the All button flashes to point at where the packs are. It
  // flashes when that happens (the search moves on, or another category is chosen), not on every
  // keystroke after.
  const foundElsewhere =
    category !== "all" && query.trim() !== "" && (perCategory.get(category) ?? 0) === 0 && found.length > 0;
  const [flashAll, setFlashAll] = useState(false);
  useEffect(() => {
    setFlashAll(foundElsewhere);
    if (!foundElsewhere) return;
    const done = setTimeout(() => setFlashAll(false), FLASH_MS);
    return () => clearTimeout(done);
  }, [foundElsewhere, category]);

  return (
    <>
      <div className="search-options">
        <div className="toggle" role="group" aria-label="Show packs">
          {PACK_SCOPES.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {categories.length > 1 && (
        <div className="search-options">
          <div className="toggle" role="group" aria-label="Category">
            <button
              type="button"
              className={flashAll ? "flash" : undefined}
              aria-pressed={category === "all"}
              onClick={() => setCategory("all")}
            >
              All<span className="count">{found.length}</span>
            </button>
            {categories.map((c) => (
              <button key={c} type="button" aria-pressed={category === c} onClick={() => setCategory(c)}>
                {PACK_CATEGORY_LABELS[c]}
                <span className="count">{perCategory.get(c) ?? 0}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <PackResults
        packs={packs}
        category={category}
        query={query}
        scope={scope}
        onShowAll={() => setCategory("all")}
      />
    </>
  );
}

type ResultProps = { query: string; scope: PackScope };

// Sorts "Dutch words 501–1000" before "Dutch words 1001–1500": numbers by value, not letter by letter.
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type PackList = NonNullable<ReturnType<typeof usePacks>["data"]>;

const searchWords = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The packs a search finds, in the order to show them, whatever their category: the filters beside
 * the list count these, and the list narrows them to the category chosen.
 * Packs whose name matches come first; the rest only match through the description. They start in
 * name order (the sort is stable), so each group stays in that order.
 */
function matchPacks(packs: PackList, query: string, scope: PackScope): PackList {
  const words = searchWords(query);
  return [...packs]
    .sort((a, b) => byName.compare(a.name, b.name))
    .map((pack) => {
      const name = pack.name.toLowerCase();
      const text = `${name} ${(pack.description ?? "").toLowerCase()}`;
      return {
        pack,
        rank: words.every((w) => name.includes(w)) ? 0 : words.every((w) => text.includes(w)) ? 1 : 2,
      };
    })
    .filter((m) => m.rank < 2)
    // A pack is "mine" once every word that can be a card in this direction is in the deck.
    .filter(({ pack }) => scope === "all" || (!!pack.availableCount && pack.addedCount === pack.availableCount))
    .sort((x, y) => x.rank - y.rank)
    .map((m) => m.pack);
}

function PackResults({
  packs,
  category,
  query,
  scope,
  onShowAll,
}: ResultProps & { packs: ReturnType<typeof usePacks>; category: CategoryFilter; onShowAll: () => void }) {
  const words = searchWords(query);
  const matching = matchPacks(packs.data ?? [], query, scope);
  const shown = matching.filter((pack) => category === "all" || pack.category === category);

  return (
    <>
      {packs.isPending && <p className="status">Loading…</p>}
      {packs.isError && <p className="status error">Could not load packs. Please refresh.</p>}
      {packs.data?.length === 0 && <p className="empty">There are no packs yet.</p>}
      {packs.data && packs.data.length > 0 && shown.length === 0 && (
        words.length > 0 && category !== "all" && matching.length > 0 ? (
          // The category chosen has nothing for this search, but other categories do: point there
          // (the All filter flashes too) rather than offering to request a pack that may exist.
          <div className="empty empty-state">
            <SearchIcon />
            <p className="empty-title">
              No packs in <span className="category-name">{PACK_CATEGORY_LABELS[category]}</span> match “{query.trim()}”
            </p>
            <p>
              {matching.length} {matching.length === 1 ? "pack matches" : "packs match"} in other categories.
            </p>
            <button type="button" className="secondary" onClick={onShowAll}>
              Show results in all categories
            </button>
          </div>
        ) : words.length > 0 ? (
          <div className="empty empty-state">
            <SearchIcon />
            <p className="empty-title">No packs match “{query.trim()}”</p>
            <p>Try different words, or ask for the pack you were hoping to find.</p>
            <PackRequest key={query.trim()} query={query.trim()} />
          </div>
        ) : (
          <p className="empty">
            {scope === "mine"
              ? "None of the packs here are entirely in your deck yet."
              : "There are no packs in this category."}
          </p>
        )
      )}

      <ul className="pack-list">
        {shown.map((pack) => {
          const available = pack.availableCount ?? 0;
          const added = pack.addedCount ?? 0;
          return (
            <li key={pack.id} className="pack-card">
              <h2>
                <Link to={`/deck/packs/${pack.id}`}>{pack.name}</Link>
              </h2>
              {pack.description && <p className="muted">{pack.description}</p>}
              {available === 0 ? (
                <p className="muted">No words available yet.</p>
              ) : (
                <>
                  <progress
                    value={added}
                    max={available}
                    aria-label={`${pack.name}: ${added} of ${available} words in your deck`}
                  />
                  <p className="muted">
                    {added === available
                      ? `All ${available} words are in your deck`
                      : `${added} of ${available} words in your deck`}
                    {pack.conceptCount > available &&
                      ` · ${pack.conceptCount - available} not available yet`}
                  </p>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
