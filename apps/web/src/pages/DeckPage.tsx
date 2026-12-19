import { Link, NavLink, Outlet, useLocation } from "react-router";
import { useStats } from "../api/hooks";
import { PageHeadActions } from "../components/PageHeadActions";
import { useAddWordsIntro } from "../hooks/useAddWordsIntro";
import { usePageTitle } from "../hooks/usePageTitle";
import { isOneOfOrNull, isString, useRemembered } from "../hooks/useRemembered";
import type { DeckContext, Scope } from "./deckContext";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The deck: what is in it, and how to get more into it. One search box sits above two views, Words
// (the words in the deck, or all of them) and Packs (with a page for each pack). The
// box and the text in it stay put when the view changes, and each view searches in its own way.
export function DeckPage() {
  usePageTitle("My deck");
  const stats = useStats();
  const intro = useAddWordsIntro();
  const { pathname } = useLocation();
  const onPacks = pathname.startsWith("/deck/packs");
  // A pack's own page is not searched, so it has no box.
  const onPack = pathname.startsWith("/deck/packs/");

  const [query, setQuery] = useRemembered("deck:query", "", isString);
  const [scopeChoice, setScope] = useRemembered<Scope | null>("deck:scope", null, isOneOfOrNull("deck", "all"));

  const total = stats.data ? stats.data.directions.reduce((sum, d) => sum + d.total, 0) : null;
  // Until a choice is made, a deck with cards starts on them, and an empty one on all the words.
  const scope = scopeChoice ?? (total === 0 ? "all" : "deck");
  // Which words to start on depends on the deck, so a view that follows it waits for the count.
  const waiting = !onPacks && scopeChoice === null && stats.isPending;

  // Until it is dismissed, the explainer stands in for everything that adds words: the packs, a
  // pack's page, and all the words. (Nothing can be added before it is read.)
  if (intro && (onPacks || scope !== "deck")) return intro;

  const context: DeckContext = { query, scope, setScope };
  return (
    <>
      <div className="page-head">
        <div>
          <h1>My deck</h1>
          {total !== null && <p className="lead">{plural(total, "card")}</p>}
        </div>
        <PageHeadActions>
          <Link to="/" className="button secondary">
            Go to dashboard
          </Link>
        </PageHeadActions>
      </div>

      <nav className="toggle deck-views" aria-label="Deck views">
        <NavLink to="/deck" end>
          Words
        </NavLink>
        <NavLink to="/deck/packs">Packs</NavLink>
      </nav>
      {!onPack && (
        <input
          type="search"
          className="search"
          placeholder="Search words or packs"
          aria-label="Search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}

      {waiting ? <p className="status">Loading…</p> : <Outlet context={context} />}
    </>
  );
}
