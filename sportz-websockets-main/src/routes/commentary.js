import { Router } from "express";
import { eq, desc } from "drizzle-orm";
import { matchIdParamSchema } from "../validation/matches.js";
import { createCommentarySchema, listCommentaryQuerySchema } from "../validation/commentary.js";
import { db, withDbRetry, handleDbError } from "../db/db.js";
import { commentary } from "../db/schema.js";
import { ingestEvent } from "../ingestor/ingest-service.js";
import { hasAdminKey, refuseWithoutAdminKey } from "../admin-key.js";

const MAX_LIMIT = 100;

// These change the match itself or name its source. The page never sends them.
const ADMIN_FIELDS = ['status', 'score', 'provider', 'providerEventId', 'metadata'];

export const commentaryRouter = Router({ mergeParams: true });

commentaryRouter.get('/', async (req, res) => {
    const paramsResult = matchIdParamSchema.safeParse(req.params);

    if (!paramsResult.success) {
        return res.status(400).json({ error: 'Invalid match ID.', details: paramsResult.error.issues });
    }

    const queryResult = listCommentaryQuerySchema.safeParse(req.query);
    if (!queryResult.success) {
        return res.status(400).json({ error: 'Invalid query parameters.', details: queryResult.error.issues });
    }

    try {
        const { id: matchId } = paramsResult.data;
        const { limit = 10 } = queryResult.data;

        const safeLimit = Math.min(limit, MAX_LIMIT);

        const results = await withDbRetry(
            () =>
                db
                    .select()
                    .from(commentary)
                    .where(eq(commentary.matchId, matchId))
                    .orderBy(desc(commentary.createdAt))
                    .limit(safeLimit),
            { isRead: true }
        );

        res.status(200).json({ data: results });
    } catch (error) {
        handleDbError(res, error, 'Failed to fetch commentary.');
    }
});

commentaryRouter.post('/', async (req, res) => {
    const paramsResult = matchIdParamSchema.safeParse(req.params);

    if (!paramsResult.success) {
        return res.status(400).json({ error: 'Invalid match ID.', details: paramsResult.error.issues });
    }

    const bodyResult = createCommentarySchema.safeParse(req.body);

    if (!bodyResult.success) {
        return res.status(400).json({ error: 'Invalid commentary payload.', details: bodyResult.error.issues });
    }

    if (ADMIN_FIELDS.some((field) => bodyResult.data[field] !== undefined) && !hasAdminKey(req)) {
        return refuseWithoutAdminKey(res);
    }

    try {
        const eventPayload = {
            matchId: paramsResult.data.id,
            ...bodyResult.data,
        };

        const ingestResult = await ingestEvent(eventPayload, {
            db,
            broadcastCommentary: res.app.locals.broadcastCommentary,
            broadcastScoreUpdate: res.app.locals.broadcastScoreUpdate,
        });

        if (ingestResult.isDuplicate) {
            return res.status(200).json({ status: 'duplicate_ignored', sequence: ingestResult.sequence });
        }

        res.status(201).json({ data: ingestResult.commentary });
    } catch (error) {
        console.error('Failed to create commentary:', error);
        res.status(500).json({ error: 'Failed to create commentary.' });
    }
});
