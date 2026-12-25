import { Router } from 'express';
import {
    createMatchSchema,
    listMatchesQuerySchema,
    matchIdParamSchema,
    updateScoreSchema,
    MATCH_STATUS
} from "../validation/matches.js";
import { matches, commentary } from "../db/schema.js";
import { db, withDbRetry, handleDbError } from "../db/db.js";
import { getMatchStatus } from "../utils/match-status.js";
import { desc, eq } from "drizzle-orm";
import { generateMatchInsights } from "../services/aiAnalyst.js";
import { hasAdminKey, refuseWithoutAdminKey } from "../admin-key.js";
import { MAX_SCORE } from "../limits.js";

export const matchRouter = Router();

const MAX_LIMIT = 100;

matchRouter.get('/', async (req, res) => {
    const parsed = listMatchesQuerySchema.safeParse(req.query);

    if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid query.', details: parsed.error.issues });
    }

    const limit = Math.min(parsed.data.limit ?? 50, MAX_LIMIT);

    try {
        const data = await withDbRetry(
            () =>
                db
                    .select()
                    .from(matches)
                    .orderBy(desc(matches.createdAt), desc(matches.id))
                    .limit(limit),
            { isRead: true }
        );

        res.json({ data });
    } catch (e) {
        handleDbError(res, e, 'Failed to list matches.');
    }
});

matchRouter.post('/', async (req, res) => {
    if (!hasAdminKey(req)) return refuseWithoutAdminKey(res);

    const parsed = createMatchSchema.safeParse(req.body);

    if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid payload.', details: parsed.error.issues });
    }

    const { data: { startTime, endTime, homeScore, awayScore } } = parsed;

    try {
        const [event] = await db.insert(matches).values({
            ...parsed.data,
            startTime: new Date(startTime),
            endTime: new Date(endTime),
            homeScore: homeScore ?? 0,
            awayScore: awayScore ?? 0,
            status: getMatchStatus(startTime, endTime),
        }).returning();

        if (res.app.locals.broadcastMatchCreated) {
            res.app.locals.broadcastMatchCreated(event);
        }

        res.status(201).json({ data: event });
    } catch (e) {
        console.error('Failed to create match:', e);
        res.status(500).json({ error: 'Failed to create match.', details: e?.message || 'Failed to create match.' });
    }
});

matchRouter.patch('/:id/score', async (req, res) => {
    const paramsParsed = matchIdParamSchema.safeParse(req.params);
    if (!paramsParsed.success) {
        return res
            .status(400)
            .json({ error: 'Invalid match id', details: paramsParsed.error.issues });
    }

    const bodyParsed = updateScoreSchema.safeParse(req.body);
    if (!bodyParsed.success) {
        return res
            .status(400)
            .json({ error: 'Invalid payload', details: bodyParsed.error.issues });
    }

    const matchId = paramsParsed.data.id;

    try {
        const [existing] = await db
            .select({
                id: matches.id,
                status: matches.status,
                startTime: matches.startTime,
                endTime: matches.endTime,
                homeScore: matches.homeScore,
                awayScore: matches.awayScore,
            })
            .from(matches)
            .where(eq(matches.id, matchId))
            .limit(1);

        if (!existing) {
            return res.status(404).json({ error: 'Match not found' });
        }

        // An older match can already have more. It stays usable, but does not grow.
        const { homeScore, awayScore } = bodyParsed.data;
        if (homeScore > Math.max(MAX_SCORE, existing.homeScore) || awayScore > Math.max(MAX_SCORE, existing.awayScore)) {
            return res.status(400).json({ error: `The highest score is ${MAX_SCORE}.` });
        }

        if (existing.status === MATCH_STATUS.SCHEDULED) {
            await db.update(matches).set({ status: MATCH_STATUS.LIVE }).where(eq(matches.id, matchId));
            existing.status = MATCH_STATUS.LIVE;
        }

        if (existing.status !== MATCH_STATUS.LIVE) {
            return res.status(409).json({ error: 'Match is not live' });
        }

        const [updated] = await db
            .update(matches)
            .set({ homeScore, awayScore })
            .where(eq(matches.id, matchId))
            .returning();

        if (res.app.locals.broadcastScoreUpdate) {
            res.app.locals.broadcastScoreUpdate(matchId, {
                homeScore: updated.homeScore,
                awayScore: updated.awayScore,
            });
        }

        res.json({ data: updated });
    } catch (err) {
        console.error('Failed to update score:', err);
        res.status(500).json({ error: 'Failed to update score' });
    }
});

matchRouter.get('/:id/ai-insights', async (req, res) => {
    const paramsParsed = matchIdParamSchema.safeParse(req.params);
    if (!paramsParsed.success) {
        return res.status(400).json({ error: 'Invalid match id', details: paramsParsed.error.issues });
    }

    const matchId = paramsParsed.data.id;

    try {
        const [match] = await withDbRetry(
            () =>
                db
                    .select()
                    .from(matches)
                    .where(eq(matches.id, matchId))
                    .limit(1),
            { isRead: true }
        );

        if (!match) {
            return res.status(404).json({ error: 'Match not found' });
        }

        const commentaryList = await withDbRetry(
            () =>
                db
                    .select()
                    .from(commentary)
                    .where(eq(commentary.matchId, matchId))
                    .orderBy(desc(commentary.createdAt))
                    .limit(20),
            { isRead: true }
        );

        const insights = await generateMatchInsights(match, commentaryList);

        res.json({ data: insights });
    } catch (err) {
        handleDbError(res, err, 'Failed to generate AI insights');
    }
});
