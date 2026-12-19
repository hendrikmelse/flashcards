import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { App } from "../App";

type Reply = { status: number; body?: unknown };
/** A handler may answer later (a promise), to hold a request open while a test looks at what happens meanwhile. */
export type Handler = (body: unknown) => Reply | Promise<Reply>;
export const json = (status: number, body?: unknown) => ({ status, body });

export const USER = {
  id: "u1",
  email: "ann@example.com",
  name: null as string | null,
  emailVerified: true,
  role: "user",
  direction: { from: "en" as "en" | "nl", to: "nl" as "en" | "nl" },
};

// Shared mutable state for one test; reset by installMockApi().
export const mock = {
  loggedIn: false,
  calls: [] as string[],
  /** Like `calls`, but exactly as sent, with the language pair in the address. */
  requests: [] as string[],
  handlers: {} as Record<string, Handler>,
};

function defaultHandlers(): Record<string, Handler> {
  return {
    "GET /auth/me": () => json(200, { user: mock.loggedIn ? USER : null }),
    "POST /auth/login": () => {
      mock.loggedIn = true;
      return json(200, { user: USER });
    },
    "POST /auth/register": () => {
      mock.loggedIn = true;
      return json(201, { user: USER });
    },
    "POST /auth/logout": () => {
      mock.loggedIn = false;
      return json(204);
    },
    "GET /deck?limit=1": () =>
      json(200, {
        summary: { total: 12, new: 5, learning: 2, relearning: 1, review: 4, dueNow: 3 },
      }),
    "GET /study/counts": () => json(200, { now: "2026-01-15T10:00:00.000Z", counts: { learning: 1, review: 3, new: 7 }, tomorrow: 0 }),
    "GET /stats": () =>
      json(200, {
        now: "2026-01-15T10:00:00.000Z",
        nextDueAt: null,
        directions: [
          { fromLanguage: "en", toLanguage: "nl", total: 12 },
        ],
      }),
    "GET /settings": () =>
      json(200, {
        email: USER.email,
        name: null,
        timezone: "UTC",
        dailyNewCardLimit: 20,
        showSentences: true,
        showForms: true,
        addWordsIntroSeen: true,
      }),
    "GET /study": () => json(200, { now: "x", counts: { learning: 0, review: 0, new: 0 }, cards: [], firstSession: false }),
    "GET /study/new": () => json(200, { cards: [], more: 0 }),
    "GET /packs": () => json(200, { packs: [] }),
    "GET /languages": () =>
      json(200, {
        languages: [
          { code: "en", name: "English" },
          { code: "nl", name: "Nederlands" },
        ],
      }),
  };
}

// Replaces fetch with a router over mock.handlers. A handler is found by the
// exact "METHOD /path?query" first, then by "METHOD /path".
export function installMockApi() {
  sessionStorage.clear(); // remembered filters
  localStorage.clear(); // remembered choices
  mock.loggedIn = false;
  mock.calls = [];
  mock.requests = [];
  mock.handlers = defaultHandlers();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const full = url.replace(/^\/api/, "");
      // Every request about the deck carries the language pair being learned. Handlers and
      // `mock.calls` leave it out, so they read the same whatever the pair; `mock.requests` keeps it.
      const path = full
        .replace(/([?&])pair=[^&]*&?/, "$1")
        .replace(/[?&]$/, "");
      const key = `${method} ${path}`;
      mock.calls.push(key);
      mock.requests.push(`${method} ${full}`);
      const handler = mock.handlers[key] ?? mock.handlers[`${method} ${path.split("?")[0]}`];
      if (!handler) throw new Error(`Unexpected request: ${key}`);
      const { status, body } = await handler(init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(status === 204 ? null : JSON.stringify(body ?? {}), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

/**
 * Serves a study session the way the server does: the cards that are due in one request, and the new
 * ones (`state: "new"`) in another, with `more` more new cards beyond them.
 */
export function serveStudy<T extends { state: string }>(
  cards: T[],
  { firstSession = false, more = 0, onDue }: { firstSession?: boolean; more?: number; onDue?: () => void } = {},
) {
  const due = cards.filter((c) => c.state !== "new");
  const fresh = cards.filter((c) => c.state === "new");
  mock.handlers["GET /study"] = () => {
    onDue?.();
    return json(200, { now: "x", counts: { learning: 0, review: due.length, new: fresh.length }, cards: due, firstSession });
  };
  mock.handlers["GET /study/new"] = () => json(200, { cards: fresh, more });
}

export function renderApp(route = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/**
 * A text matcher for an example sentence by its whole text. The card's word in a sentence sits in its
 * own element, so the paragraph's own text is only the rest of it; this matches on all of it.
 */
export const sentence =
  (text: string) =>
  (_content: string, element: Element | null): boolean =>
    element?.matches("p.sentence") === true && element.textContent === text;
