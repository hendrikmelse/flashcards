export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: unknown,
  ) {
    super(message);
  }
}

// Told when a request that needs a signed-in user is refused with a 401: the session is over (it ran
// out, or was ended elsewhere). The 401s of the sign-in forms themselves ("wrong password") are not that.
let onSignedOut: (() => void) | null = null;
export function setSignedOutHandler(handler: (() => void) | null) {
  onSignedOut = handler;
}

// Counts the sessions (a sign-in or a sign-out starts a new one). A 401 for a request that was sent
// during an earlier session says nothing about the current one: a retry sent just before the user
// signed in again can be refused after they did.
let session = 0;
export function startedNewSession() {
  session++;
}

type Options = { method?: "GET" | "POST" | "PATCH"; body?: unknown };

// All requests go to the same origin under /api (see vite.config.ts), so the
// session cookie is sent automatically.
export async function api<T>(path: string, { method = "GET", body }: Options = {}): Promise<T> {
  const sentIn = session;
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 204) return undefined as T;

  const data: unknown = await res.json().catch(() => undefined);
  if (res.status === 401 && !path.startsWith("/auth/") && sentIn === session) onSignedOut?.();
  if (!res.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data
        ? String((data as { error: unknown }).error)
        : res.statusText;
    throw new ApiError(res.status, message, data);
  }
  return data as T;
}
