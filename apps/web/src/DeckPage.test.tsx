import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockApi, json, mock, renderApp, sentence } from "./test/harness";

const DAY = 86_400_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const entry = (language: string, lemma: string, details: Record<string, unknown> = {}) => ({
  language,
  lemma,
  partOfSpeech: "noun",
  details,
});

const card = (id: string, en: string, nl: string, extra: Record<string, unknown> = {}) => ({
  id,
  conceptId: `c-${id}`,
  fromLanguage: "en",
  toLanguage: "nl",
  state: "new",
  dueAt: at(0),
  addedAt: at(-DAY),
  front: [entry("en", en)],
  back: [entry("nl", nl, { article: "de" })],
  ...extra,
});

const summary = { total: 12, new: 5, learning: 2, relearning: 1, review: 4, dueNow: 3 };
const lastList = () => mock.calls.filter((c) => c.startsWith("GET /deck?limit=50")).at(-1)!;

beforeEach(() => {
  installMockApi();
  mock.loggedIn = true;
  localStorage.removeItem("dashboardDirection:en-nl");
  mock.handlers["GET /deck"] = () =>
    json(200, {
      summary,
      hasMore: false,
      cards: [
        card("a", "dog", "hond"),
        card("b", "house", "huis", { state: "review", dueAt: at(3 * DAY + 3_600_000) }),
        card("c", "water", "water", { state: "learning", dueAt: at(-60_000) }),
        card("d", "cat", "kat", { state: "relearning", dueAt: at(-60_000) }),
      ],
    });
});
afterEach(() => vi.unstubAllGlobals());

describe("dashboard link", () => {
  it("has a button that opens the deck", async () => {
    renderApp("/");
    // One in the page header, and one across from the "Your deck" heading that a phone shows.
    for (const link of await screen.findAllByRole("link", { name: "View deck" })) {
      expect(link).toHaveAttribute("href", "/deck");
    }
  });
});

describe("looking at a card in full", () => {
  const dogCard = () =>
    card("a", "dog", "hond", {
      state: "review",
      dueAt: at(3 * DAY + 3_600_000),
      front: [entry("en", "dog", { plural: "dogs" })],
      back: [entry("nl", "hond", { article: "de", plural: "honden" })],
    });
  const houseCard = () => card("b", "house", "huis");
  const sentences = { front: [["The dog barks.", "I walk the dog.", "A big dog."]], back: [["De hond blaft."]] };

  beforeEach(() => {
    mock.handlers["GET /deck"] = () =>
      json(200, { summary, hasMore: false, cards: [dogCard(), houseCard()] });
    mock.handlers["GET /deck/a"] = () => json(200, { card: dogCard(), sentences });
    mock.handlers["GET /deck/b"] = () => json(200, { card: houseCard(), sentences: { front: [], back: [] } });
  });
  afterEach(() => {
    document.body.style.overflow = "";
  });

  const open = async (user: ReturnType<typeof userEvent.setup>, name = "Open card: dog") => {
    await user.click(await screen.findByRole("button", { name }));
    return screen.findByRole("dialog");
  };

  it("opens the card when you click it, showing both sides with their flags", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);

    expect(dialog).toHaveAccessibleName("Card: dog");
    const front = within(within(dialog).getByRole("region", { name: "Front" }));
    expect(front.getByText("dog")).toBeInTheDocument();
    expect(front.getByRole("img", { name: "English" })).toBeInTheDocument();
    const back = within(within(dialog).getByRole("region", { name: "Back" }));
    expect(back.getByText("de hond")).toBeInTheDocument();
    expect(back.getByRole("img", { name: "Nederlands" })).toBeInTheDocument();
    expect(within(dialog).getByText("English to Nederlands")).toBeInTheDocument();
  });

  it("shows every example sentence, each on its own side", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    const front = within(within(dialog).getByRole("region", { name: "Front" }));
    expect(await front.findByText(sentence("The dog barks."))).toBeInTheDocument();
    expect(front.getByText(sentence("I walk the dog."))).toBeInTheDocument();
    expect(front.getByText(sentence("A big dog."))).toBeInTheDocument();
    const back = within(within(dialog).getByRole("region", { name: "Back" }));
    expect(back.getByText(sentence("De hond blaft."))).toBeInTheDocument();
    expect(back.queryByText(sentence("The dog barks."))).not.toBeInTheDocument();
  });

  it("shows the word forms on both sides", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    const front = within(within(dialog).getByRole("region", { name: "Front" }));
    expect(front.getByText("dogs")).toBeInTheDocument(); // the English plural, not hidden as it is in a study session
    const back = within(within(dialog).getByRole("region", { name: "Back" }));
    expect(back.getByText("honden")).toBeInTheDocument();
  });

  it("shows where the card stands", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    const facts = within(within(dialog).getByLabelText("Where this card stands"));
    expect(facts.getByText("Status").nextSibling).toHaveTextContent("Review");
    expect(facts.getByText("Due").nextSibling).toHaveTextContent("in 3 days");
    expect(facts.getByText("Added")).toBeInTheDocument();
  });

  it("says so for a card that has not been studied", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user, "Open card: house");
    const facts = within(dialog);
    expect(facts.getByText("Status").nextSibling).toHaveTextContent("New");
    expect(facts.getByText("Due").nextSibling).toHaveTextContent("Not studied yet");
    expect(facts.queryByText("Forgotten")).not.toBeInTheDocument();
    expect(await facts.findByText("No example sentences yet.")).toBeInTheDocument();
  });

  it("shows the words straight away, and says so if the sentences cannot be loaded", async () => {
    mock.handlers["GET /deck/a"] = () => json(500, { error: "boom" });
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    expect(within(dialog).getByText("de hond")).toBeInTheDocument();
    expect(await within(dialog).findByText("Could not load the example sentences.")).toBeInTheDocument();
    expect(within(dialog).queryByText(sentence("The dog barks."))).not.toBeInTheDocument();
  });

  it("shows the sentences whatever the study card settings say", async () => {
    mock.handlers["GET /settings"] = () =>
      json(200, { email: "a@b.c", name: null, timezone: "UTC", dailyNewCardLimit: 20, showSentences: false, showForms: false });
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    expect(await within(dialog).findByText(sentence("The dog barks."))).toBeInTheDocument();
    expect(within(dialog).getByText("honden")).toBeInTheDocument();
  });

  it("closes with the Close button, and focus goes back to the card", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await open(user);
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open card: dog" })).toHaveFocus();
  });

  it("closes with Escape", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await open(user);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes when you click outside it, but not when you click inside", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    await user.click(within(dialog).getByText("English to Nederlands"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(dialog.parentElement!); // the dimmed area around it
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps keyboard focus inside while it is open", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await open(user);
    await user.tab();
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    await user.tab({ shift: true });
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  });

  it("can be opened from the keyboard", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    (await screen.findByRole("button", { name: "Open card: dog" })).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("stops the page behind it from scrolling, and lets it again afterwards", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await open(user);
    expect(document.body.style.overflow).toBe("hidden");
    await user.keyboard("{Escape}");
    expect(document.body.style.overflow).toBe("");
  });

  it("lets you report a problem with the card", async () => {
    const reports: unknown[] = [];
    mock.handlers["POST /concepts/c-a/report"] = (body) => {
      reports.push(body);
      return json(201, { ok: true });
    };
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Report a problem" }));
    await user.type(within(dialog).getByLabelText(/Details/), "Should be hond");
    await user.click(within(dialog).getByRole("button", { name: "Send report" }));
    expect(await within(dialog).findByText("Thanks! We’ll take a look.")).toBeInTheDocument();
    expect(reports).toEqual([
      { fromLanguage: "en", toLanguage: "nl", reason: "translation", note: "Should be hond" },
    ]);
    // Still open: sending a report does not close the card.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes the card with Escape even with the report form open", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Report a problem" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens a different card when another is chosen", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await open(user);
    await user.keyboard("{Escape}");
    const dialog = await open(user, "Open card: house");
    expect(dialog).toHaveAccessibleName("Card: house");
    expect(within(dialog).getByText("de huis")).toBeInTheDocument();
  });
});

describe("deck page", () => {
  it("is reachable from My deck in the main navigation, which is highlighted while there", async () => {
    const user = userEvent.setup();
    renderApp("/");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "My deck" })).not.toHaveClass("active");

    await user.click(within(nav).getByRole("link", { name: "My deck" }));
    expect(await screen.findByRole("heading", { name: "My deck" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "My deck" })).toHaveClass("active");
    expect(within(nav).getByRole("link", { name: "Dashboard" })).not.toHaveClass("active");
  });

  it("lists each card with its status and when it is due", async () => {
    renderApp("/deck");
    const rows = within(await screen.findByRole("list")).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent("dog→de hond");
    expect(rows[0]).toHaveTextContent("New");
    expect(rows[0]).toHaveTextContent("Not studied yet");
    expect(rows[1]).toHaveTextContent("Review");
    expect(rows[1]).toHaveTextContent("Due in 3 days");
    expect(rows[2]).toHaveTextContent("Learning");
    expect(rows[2]).toHaveTextContent("Due now");
    expect(rows[3]).toHaveTextContent("Relearning");
    expect(rows[3]).not.toHaveTextContent(/lapse/i);
    expect(screen.getByText("12 cards")).toBeInTheDocument();
  });

  it("has Go to dashboard as a button at the top right", async () => {
    renderApp("/deck");
    const back = await screen.findByRole("link", { name: "Go to dashboard" });
    expect(back).toHaveAttribute("href", "/");
    expect(back).toHaveClass("button");
    expect(back.parentElement).toHaveClass("page-head-actions");
    expect(back.closest(".page-head")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add more words" })).not.toBeInTheDocument();
    // The old text link above the heading is gone.
    expect(screen.queryByRole("link", { name: "← Dashboard" })).not.toBeInTheDocument();
  });

  it("keeps Go to dashboard when the deck is empty", async () => {
    mock.handlers["GET /deck"] = () =>
      json(200, { summary: { total: 0, new: 0, learning: 0, relearning: 0, review: 0, dueNow: 0 }, hasMore: false, cards: [] });
    renderApp("/deck");
    expect(await screen.findByRole("link", { name: "Go to dashboard" })).toHaveAttribute("href", "/");
  });

  it("has the Words and Packs views, opening on Words", async () => {
    renderApp("/deck");
    const views = await screen.findByRole("navigation", { name: "Deck views" });
    expect(within(views).getByRole("link", { name: "Words" })).toHaveAttribute("href", "/deck");
    expect(within(views).getByRole("link", { name: "Words" })).toHaveAttribute("aria-current", "page");
    expect(within(views).getByRole("link", { name: "Packs" })).toHaveAttribute("href", "/deck/packs");
    expect(within(views).getByRole("link", { name: "Packs" })).not.toHaveAttribute("aria-current");
  });

  it("highlights My deck in the main navigation on every view of it", async () => {
    for (const path of ["/deck", "/deck/packs", "/deck/packs/p1"]) {
      const view = renderApp(path);
      const nav = await screen.findByRole("navigation", { name: "Main" });
      await waitFor(() => expect(within(nav).getByRole("link", { name: "My deck" })).toHaveClass("active"));
      view.unmount();
    }
  });

  describe("the search box", () => {
    it("stays as it is, with its text, when switching between the views", async () => {
      mock.handlers["GET /packs"] = () => json(200, { packs: [] });
      const user = userEvent.setup();
      renderApp("/deck");
      const box = await screen.findByRole("searchbox", { name: "Search" });
      const placeholder = box.getAttribute("placeholder");
      await user.type(box, "hu");

      await user.click(screen.getByRole("link", { name: "Packs" }));
      const onPacks = await screen.findByRole("searchbox", { name: "Search" });
      expect(onPacks).toHaveValue("hu");
      expect(onPacks).toHaveAttribute("placeholder", placeholder);

      await user.click(screen.getByRole("link", { name: "Words" }));
      expect(await screen.findByRole("searchbox", { name: "Search" })).toHaveValue("hu");
    });

    it("is the same one for the cards in the deck and for all the words", async () => {
      mock.handlers["GET /concepts/search"] = () => json(200, { concepts: [], hasMore: false });
      const user = userEvent.setup();
      renderApp("/deck");
      await user.type(await screen.findByRole("searchbox", { name: "Search" }), "hu");
      await user.click(screen.getByRole("button", { name: "All words" }));
      expect(screen.getByRole("searchbox", { name: "Search" })).toHaveValue("hu");
      await vi.waitFor(() => expect(mock.calls.some((c) => c.includes("/concepts/search?q=hu"))).toBe(true));
    });
  });

  describe("which words the Words view lists", () => {
    const group = async () => within(await screen.findByRole("group", { name: "Show words" }));

    it("offers My words and All words, opening on My words", async () => {
      renderApp("/deck");
      const scopes = await group();
      expect(scopes.getAllByRole("button").map((b) => b.textContent)).toEqual(["My words", "All words"]);
      expect(scopes.getByRole("button", { name: "My words" })).toHaveAttribute("aria-pressed", "true");
      expect(await screen.findByText("12 cards")).toBeInTheDocument();
      expect(await screen.findByRole("group", { name: "Status" })).toBeInTheDocument();
    });

    it("opens on All words when the deck is empty", async () => {
      mock.handlers["GET /stats"] = () =>
        json(200, { now: "2026-01-15T10:00:00.000Z", nextDueAt: null, directions: [{ fromLanguage: "en", toLanguage: "nl", total: 0 }] });
      mock.handlers["GET /concepts/search"] = () => json(200, { concepts: [], hasMore: false });
      renderApp("/deck");
      expect((await group()).getByRole("button", { name: "All words" })).toHaveAttribute("aria-pressed", "true");
    });

    it("lists all the words alphabetically while the search box is empty, with no letters needed", async () => {
      const searches = () => mock.calls.filter((c) => c.startsWith("GET /concepts/search"));
      mock.handlers["GET /concepts/search"] = () => json(200, { concepts: [], hasMore: false });
      const user = userEvent.setup();
      renderApp("/deck");
      await user.click((await group()).getByRole("button", { name: "All words" }));
      await vi.waitFor(() => expect(searches().at(-1)).toContain("search?q=&"));

      // One letter is enough to search, too.
      await user.type(screen.getByRole("searchbox", { name: "Search" }), "h");
      await vi.waitFor(() => expect(searches().at(-1)).toContain("search?q=h&"));
    });

    it("does not leave out the words in the deck, but marks them", async () => {
      mock.handlers["GET /concepts/search"] = () => json(200, { concepts: [], hasMore: false });
      const user = userEvent.setup();
      renderApp("/deck");
      await user.click((await group()).getByRole("button", { name: "All words" }));
      await vi.waitFor(() => expect(mock.calls.some((c) => c.startsWith("GET /concepts/search"))).toBe(true));
      expect(mock.calls.filter((c) => c.includes("hideInDeck"))).toEqual([]);
    });

    it("has no option for only the words not in the deck", async () => {
      renderApp("/deck");
      const scopes = await group();
      expect(scopes.queryByRole("button", { name: /not in deck/i })).not.toBeInTheDocument();
    });

    it("has the filters and sorting of the cards only for the words in the deck", async () => {
      const user = userEvent.setup();
      renderApp("/deck");
      await screen.findByRole("group", { name: "Status" });
      await user.click((await group()).getByRole("button", { name: "All words" }));
      expect(screen.queryByRole("group", { name: "Status" })).not.toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Sort by" })).not.toBeInTheDocument();
    });
  });

  it("shows how many cards are in each stage, counting relearning as learning", async () => {
    renderApp("/deck");
    const stages = await screen.findByRole("group", { name: "Status" });
    expect(within(stages).getByRole("button", { name: /All/ })).toHaveTextContent("12");
    expect(within(stages).getByRole("button", { name: /New/ })).toHaveTextContent("5");
    expect(within(stages).getByRole("button", { name: /Learning/ })).toHaveTextContent("3");
    expect(within(stages).getByRole("button", { name: /Review/ })).toHaveTextContent("4");
  });

  it("filters by stage, soonest due first for studied stages", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await user.click(await screen.findByRole("button", { name: /Review/ }));
    await screen.findAllByRole("listitem");
    expect(lastList()).toContain("state=review");
    expect(lastList()).toContain("sort=due&order=asc");

    await user.click(screen.getByRole("button", { name: /New/ }));
    await screen.findAllByRole("listitem");
    expect(lastList()).toContain("state=new");
    expect(lastList()).toContain("sort=added&order=desc");
  });

  it("starts newest first, and lets you pick another sort", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const select = await screen.findByRole("combobox", { name: "Sort by" });
    expect(select).toHaveValue("added");
    expect(lastList()).toContain("sort=added&order=desc");

    for (const [value, order] of [
      ["due", "asc"],
      ["status", "asc"],
      ["alpha", "asc"],
    ] as const) {
      await user.selectOptions(select, value);
      await vi.waitFor(() => expect(lastList()).toContain(`sort=${value}&order=${order}`));
    }
  });

  it("reverses the order, and goes back to the natural order when the sort changes", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    const select = await screen.findByRole("combobox", { name: "Sort by" });
    await user.selectOptions(select, "status");
    await user.click(await screen.findByRole("button", { name: /Reverse order, currently New to review/ }));
    await vi.waitFor(() => expect(lastList()).toContain("sort=status&order=desc"));
    expect(screen.getByRole("button", { name: /currently Review to new/ })).toBeInTheDocument();

    await user.selectOptions(select, "alpha");
    await vi.waitFor(() => expect(lastList()).toContain("sort=alpha&order=asc"));
    expect(screen.getByRole("button", { name: /currently A to Z/ })).toBeInTheDocument();
  });

  it("keeps a sort you chose when the stage changes", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await user.selectOptions(await screen.findByRole("combobox", { name: "Sort by" }), "alpha");
    await user.click(screen.getByRole("button", { name: /Review/ }));
    await vi.waitFor(() => expect(lastList()).toContain("state=review"));
    expect(lastList()).toContain("sort=alpha");
  });

  describe("remembering the filters", () => {
    const leaveAndReturn = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole("link", { name: "Go to dashboard" }));
      await user.click((await screen.findAllByRole("link", { name: "View deck" }))[0]!);
      await screen.findByRole("heading", { name: "My deck" });
    };

    it("finds the stage, search, sort, and order as they were", async () => {
      const user = userEvent.setup();
      renderApp("/deck");
      await user.click(await screen.findByRole("button", { name: /^Review/ }));
      await user.type(screen.getByRole("searchbox", { name: "Search" }), "hu");
      await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "alpha");
      await user.click(screen.getByRole("button", { name: /Reverse order/ })); // A to Z becomes Z to A
      await vi.waitFor(() => expect(lastList()).toContain("sort=alpha&order=desc"));

      await leaveAndReturn(user);

      expect(await screen.findByRole("button", { name: /^Review/ })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("searchbox", { name: "Search" })).toHaveValue("hu");
      expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveValue("alpha");
      expect(screen.getByRole("button", { name: /currently Z to A/ })).toBeInTheDocument();
      // And the list is asked for with them straight away.
      await vi.waitFor(() => {
        expect(lastList()).toContain("state=review");
        expect(lastList()).toContain("q=hu");
        expect(lastList()).toContain("sort=alpha&order=desc");
      });
    });

    it("keeps the default sort for a stage until a sort is chosen", async () => {
      const user = userEvent.setup();
      renderApp("/deck");
      await user.click(await screen.findByRole("button", { name: /^Learning/ }));
      await leaveAndReturn(user);
      expect(await screen.findByRole("button", { name: /^Learning/ })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveValue("due"); // the stage's own default
    });

    it("survives reloading the page", async () => {
      const user = userEvent.setup();
      const view = renderApp("/deck");
      await user.click(await screen.findByRole("button", { name: /^New/ }));
      view.unmount();
      renderApp("/deck");
      expect(await screen.findByRole("button", { name: /^New/ })).toHaveAttribute("aria-pressed", "true");
    });

    it("starts clean when what was remembered is no longer valid", async () => {
      sessionStorage.setItem("remembered:en-nl:deck:stage", JSON.stringify("archived"));
      sessionStorage.setItem("remembered:en-nl:deck:sort", JSON.stringify("sparkle"));
      renderApp("/deck");
      expect(await screen.findByRole("button", { name: /^All\d/ })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveValue("added");
    });
  });

  it("searches the deck", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await user.type(await screen.findByRole("searchbox", { name: "Search" }), "hond");
    await vi.waitFor(() => expect(lastList()).toContain("q=hond"));
  });

  it("says when nothing matches", async () => {
    const user = userEvent.setup();
    renderApp("/deck");
    await screen.findAllByRole("listitem");
    mock.handlers["GET /deck"] = () => json(200, { summary, hasMore: false, cards: [] });
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "zzz");
    expect(await screen.findByText("No cards match.")).toBeInTheDocument();
  });

  it("narrows to one direction with the toggle, and labels the direction when showing both", async () => {
    const dir = (from: string, to: string) => ({
      fromLanguage: from, toLanguage: to, total: 6,
    });
    mock.handlers["GET /stats"] = () =>
      json(200, { now: at(0), nextDueAt: null, directions: [dir("en", "nl"), dir("nl", "en")] });
    const user = userEvent.setup();
    renderApp("/deck");
    expect(await screen.findAllByText("EN → NL")).not.toHaveLength(0); // tag on each row, and the toggle

    await user.click(await screen.findByRole("button", { name: "NL → EN" }));
    await vi.waitFor(() => expect(lastList()).toContain("fromLanguage=nl&toLanguage=en"));
    expect(screen.getByRole("button", { name: "NL → EN" })).toHaveAttribute("aria-pressed", "true");
  });

  it("always shows the whole deck's size at the top, whichever direction is selected", async () => {
    const dir = (from: string, to: string, total: number) => ({
      fromLanguage: from, toLanguage: to, total,
    });
    mock.handlers["GET /stats"] = () =>
      json(200, { now: at(0), nextDueAt: null, directions: [dir("en", "nl", 300), dir("nl", "en", 66)] });
    // The list's own summary is for the selected direction only.
    mock.handlers["GET /deck"] = () =>
      json(200, { summary: { ...summary, total: 66 }, hasMore: false, cards: [card("a", "dog", "hond")] });
    const user = userEvent.setup();
    renderApp("/deck");
    expect(await screen.findByText("366 cards")).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "NL → EN" }));
    await vi.waitFor(() => expect(lastList()).toContain("fromLanguage=nl&toLanguage=en"));
    expect(screen.getByText("366 cards")).toBeInTheDocument();
  });

  it("loads more cards on request", async () => {
    mock.handlers["GET /deck"] = () =>
      lastList().includes("offset=0") || !lastList().includes("offset=")
        ? json(200, { summary, hasMore: true, cards: [card("a", "dog", "hond")] })
        : json(200, { summary, hasMore: false, cards: [card("b", "house", "huis")] });
    const user = userEvent.setup();
    renderApp("/deck");
    await screen.findByText("dog");
    await user.click(screen.getByRole("button", { name: "Load more cards" }));
    expect(await screen.findByText("house")).toBeInTheDocument();
    expect(screen.getByText("dog")).toBeInTheDocument();
    expect(lastList()).toContain("offset=50");
    expect(screen.queryByRole("button", { name: "Load more cards" })).not.toBeInTheDocument();
  });

  it("points an empty deck at the packs", async () => {
    mock.handlers["GET /deck"] = () =>
      json(200, { summary: { total: 0, new: 0, learning: 0, relearning: 0, review: 0, dueNow: 0 }, hasMore: false, cards: [] });
    renderApp("/deck");
    expect(await screen.findByText("Your deck is empty")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Browse packs" })).toHaveAttribute("href", "/deck/packs");
  });

  it("opens Browse packs on all packs, even if My packs was chosen before", async () => {
    sessionStorage.setItem("remembered:packs:scope", JSON.stringify("mine"));
    mock.handlers["GET /deck"] = () =>
      json(200, { summary: { total: 0, new: 0, learning: 0, relearning: 0, review: 0, dueNow: 0 }, hasMore: false, cards: [] });
    const user = userEvent.setup();
    renderApp("/deck");
    await user.click(await screen.findByRole("link", { name: "Browse packs" }));
    expect(await screen.findByRole("button", { name: "All packs" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "My packs" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows an error when the deck cannot be loaded", async () => {
    mock.handlers["GET /deck"] = () => json(500, { error: "boom" });
    renderApp("/deck");
    expect(await screen.findByText(/Could not load your deck/)).toBeInTheDocument();
  });
});
