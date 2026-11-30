import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, setSignedOutHandler, startedNewSession } from "./client";

let respond: (status: number) => void;
const handler = vi.fn();

beforeEach(() => {
  handler.mockReset();
  setSignedOutHandler(handler);
  // A request that stays open until the test answers it.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = (status) => resolve(new Response(JSON.stringify({ error: "no" }), { status }));
        }),
    ),
  );
});
afterEach(() => {
  setSignedOutHandler(null);
  vi.unstubAllGlobals();
});

describe("a 401", () => {
  it("tells the handler that the session is over", async () => {
    const result = api("/study").catch((e) => e);
    respond(401);
    expect(await result).toMatchObject({ status: 401 }); // and still throws
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("is not that for the sign-in forms and the other /auth requests", async () => {
    const result = api("/auth/login", { method: "POST", body: {} }).catch((e) => e);
    respond(401);
    await result;
    expect(handler).not.toHaveBeenCalled();
  });

  it("is not that for other errors", async () => {
    const result = api("/study").catch((e) => e);
    respond(500);
    await result;
    expect(handler).not.toHaveBeenCalled();
  });

  it("says nothing about a session that began after the request was sent", async () => {
    const result = api("/reviews", { method: "POST", body: {} }).catch((e) => e);
    startedNewSession(); // the user signed in again meanwhile
    respond(401);
    await result;
    expect(handler).not.toHaveBeenCalled();
  });
});
