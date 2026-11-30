import { createContext, useContext, useState, type ReactNode } from "react";
import type { Rating } from "@flashcards/shared";
import { api } from "../api/client";
import { ReviewOutbox } from "./outbox";

export type ReviewVars = { cardId: string; rating: Rating; clientReviewId: string; timeTakenMs: number };

const Context = createContext<ReviewOutbox<ReviewVars> | null>(null);

// The outbox of answers lives above the pages, so that it outlasts the study page: answers that could
// not be saved yet (the user was signed out, say) are still sent once they can be.
export function ReviewOutboxProvider({ children }: { children: ReactNode }) {
  const [outbox] = useState(
    () =>
      new ReviewOutbox<ReviewVars>((v) =>
        api("/reviews", {
          method: "POST",
          body: { userCardId: v.cardId, rating: v.rating, clientReviewId: v.clientReviewId, timeTakenMs: v.timeTakenMs },
        }),
      ),
  );
  return <Context.Provider value={outbox}>{children}</Context.Provider>;
}

export function useReviewOutbox(): ReviewOutbox<ReviewVars> {
  const outbox = useContext(Context);
  if (!outbox) throw new Error("useReviewOutbox needs a ReviewOutboxProvider");
  return outbox;
}
