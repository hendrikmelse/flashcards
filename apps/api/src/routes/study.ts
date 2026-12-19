import type { FastifyInstance, FastifyReply } from "fastify";
import {
  pairQuerySchema,
  studyNewQuerySchema,
  submitReviewSchema,
  undoReviewSchema,
} from "@flashcards/shared";
import type { Scheduler } from "../srs/engine.js";
import type { Db } from "../db/types.js";
import { getDueCards, getNewCards, getStudyCounts } from "../study/queue.js";
import { submitReview, undoReview } from "../study/review.js";

const invalid = (reply: FastifyReply, issues: unknown) =>
  reply.code(400).send({ error: "Invalid input", issues });

export async function studyRoutes(
  app: FastifyInstance,
  { db, scheduler }: { db: Db; scheduler: Scheduler },
) {
  // Read-only: every card that is due, to study in a session. Safe to call repeatedly; unanswered
  // cards simply come back.
  app.get("/study", { preHandler: app.requireAuth }, async (req, reply) => {
    const d = pairQuerySchema.safeParse(req.query);
    if (!d.success) return invalid(reply, d.error.issues);

    return getDueCards(db, req.user!.id, d.data, new Date(), scheduler);
  });

  // Read-only: new cards for a session, which decides where to put them among the due ones.
  app.get("/study/new", { preHandler: app.requireAuth }, async (req, reply) => {
    const d = pairQuerySchema.safeParse(req.query);
    const q = studyNewQuerySchema.safeParse(req.query);
    if (!d.success) return invalid(reply, d.error.issues);
    if (!q.success) return invalid(reply, q.error.issues);

    return getNewCards(db, req.user!.id, { ...d.data, limit: q.data.limit }, new Date());
  });

  // Just the counts, for the dashboard: no cards are ranked or loaded.
  app.get("/study/counts", { preHandler: app.requireAuth }, async (req, reply) => {
    const d = pairQuerySchema.safeParse(req.query);
    if (!d.success) return invalid(reply, d.error.issues);
    return getStudyCounts(db, req.user!.id, d.data, new Date());
  });

  // Takes the latest answer to a card back.
  app.post("/reviews/undo", { preHandler: app.requireAuth }, async (req, reply) => {
    const body = undoReviewSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error.issues);

    const outcome = await undoReview(db, req.user!.id, body.data.clientReviewId);
    switch (outcome.kind) {
      case "not_found":
        return reply.code(404).send({ error: "Answer not found" });
      case "superseded":
        return reply.code(409).send({ error: "The card has been answered again since" });
      case "unavailable":
        return reply.code(409).send({ error: "This answer cannot be undone" });
      case "ok":
        return outcome.result;
    }
  });

  app.post("/reviews", { preHandler: app.requireAuth }, async (req, reply) => {
    const body = submitReviewSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error.issues);

    const outcome = await submitReview(db, scheduler, req.user!.id, body.data, new Date());
    switch (outcome.kind) {
      case "not_found":
        return reply.code(404).send({ error: "Card not found" });
      case "conflict":
        return reply
          .code(409)
          .send({ error: "clientReviewId was already used for a different card" });
      case "ok":
        return outcome.result;
    }
  });
}
