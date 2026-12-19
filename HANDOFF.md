# Handoff: branch `merge-deck-and-add-words`

Temporary notes so work can continue on another machine. Delete this file before opening the PR.
Nothing here is secret: the production address, credentials and `.env` are deliberately left out.

## State

- Branch `merge-deck-and-add-words`, one commit on top of `main`'s tip at the time. **Not yet PR'd, not merged.**
- `npm run typecheck` is clean, API tests pass (431) and web tests pass (549), run just before committing.
- Not done by hand in a browser since the study-session change below: worth a manual session on a deck
  with a big backlog (see "Check next").

## What this branch does

1. **Reports pages**: the type-filter counts follow the open/resolved filter; labels shortened to
   All / Words / Bugs / Features / Packs (also on the admin dashboard and admin reports).
2. **One "My deck" page** replaces "My deck" + "Add words" (`apps/web/src/pages/DeckPage.tsx` is the
   shell with the shared search box; `DeckWords.tsx` = My words / All words; `DeckCards.tsx` = the cards
   in the deck; `DeckPacks.tsx` = packs, with My packs (entirely in deck) / All packs; `deckContext.ts`
   = shared query + scope). Routes: `/deck`, `/deck/packs`, `/deck/packs/:id`. No redirects from old links.
   - Words search needs no minimum length; an empty box lists words alphabetically (API: empty `q` allowed).
   - The explainer ("Welcome to your word deck!") now opens with "Every word you add to your deck becomes
     two cards, one for each direction". The dashboard "How it works" text was updated.
   - Dashboard: the starter-pack button is gone; the empty-deck hero has one primary button,
     "Browse word packs" (`/deck/packs`). The empty-deck "Browse packs" link in the deck opens on All packs.
3. **Undo has no time limit**: the study page keeps "Undo" until the next answer, and the server's 60 s
   window (`UNDO_WINDOW_MS`, the "expired" outcome) is removed. Still refused (409): the card was answered
   again since, or the answer predates undo.
4. **Study session rewrite (no more batching)**
   - `GET /study` = every due card, ranked (most likely forgotten first), plus counts and `firstSession`.
   - `GET /study/new?limit=` = new cards in order (default: what the daily limit allows; max 100) and `more`
     (new cards beyond those). `limit`, `asOf`, `total`, `moreNew` are gone.
   - The browser (`apps/web/src/study/session.ts`, `pages/StudyPage.tsx`) asks for both at the start and
     holds the new cards back while more than `BACKLOG_LIMIT` (100, in `packages/shared`) due cards are left
     (new cards are not counted; missed Again cards are). Then it mixes them in from the front, one new card
     to every 1 to 3 others. A new card answered Good/Easy brings another: the browser asks `/study/new`
     when no new card is left to come. Dashboard counts still include new cards.
   - Server code: `apps/api/src/study/queue.ts` (`getDueCards`, `getNewCards`), `routes/study.ts`.

## Decisions made with the owner

- The 100 counts due cards only (learning + review), not new ones. Exactly 100 allows new cards.
- No cap on how many due cards `/study` sends (payload size is unmeasured; fix would be lazy sentences).
- Extra new cards (unlocked by known words) come from a separate request, not in the first response.
- The "reverse studied today" rule for ordering new cards now runs per request, not per batch.

## Check next

- Try a real session with a large backlog (>100 due) and some new cards: new cards should only appear once
  100 or fewer due cards remain, 1 to 3 cards apart. Watch the size/time of `GET /study` on a big deck.
- The Study page's empty state still has a "Browse words" link; the dashboard says "Browse word packs".
  Rename it too if the owner wants them to match. Those links open on whichever packs scope was last chosen.
- `undoExpired` (an action name in `session.ts`) now only fires when the server refuses an undo; the name is
  a little off. Renaming touches the reducer and its tests.
- The server still supports `hideInDeck` on `GET /concepts/search`; the UI no longer uses it.

## Before opening the PR

- Delete this file.
- Per CLAUDE.md the owner merges PRs; after merge: watch CI, no content import is needed (no content change).
- No migration was added.

## Working on another machine

- `git fetch && git checkout merge-deck-and-add-words`, then `npm install` (the lockfile was left as on `main`).
- Run tests from PowerShell (see CLAUDE.md); typecheck with `npm run typecheck`.
- For a throwaway dev setup, CLAUDE.md describes a scratch Postgres container. (A local, untracked
  in-memory PGlite script was used on the previous machine and is not in the repo.)
