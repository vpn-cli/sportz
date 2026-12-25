import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'http';
import { eq, asc } from 'drizzle-orm';
import { db } from '../src/db/db.js';
import { matches, commentary } from '../src/db/schema.js';
import { matchRouter } from '../src/routes/matches.js';
import { commentaryRouter } from '../src/routes/commentary.js';
import { runLiveIngest } from '../src/ingestor/live-runner.js';

const realFetch = globalThis.fetch;

describe('Live ingest from football-data.org through the HTTP API', () => {
    let server;
    let apiUrl;
    let providerMatchId;
    let broadcastScoreUpdate;

    beforeEach(async () => {
        providerMatchId = Date.now();
        broadcastScoreUpdate = vi.fn();
        vi.stubEnv('ADMIN_API_KEY', 'key-of-the-live-feed');

        const app = express();
        app.use(express.json());
        app.locals.broadcastScoreUpdate = broadcastScoreUpdate;
        app.use('/matches', matchRouter);
        app.use('/matches/:id/commentary', commentaryRouter);

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        apiUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await new Promise((resolve) => server.close(resolve));

        const match = await storedMatch();
        if (match) {
            await db.delete(commentary).where(eq(commentary.matchId, match.id));
            await db.delete(matches).where(eq(matches.id, match.id));
        }
    });

    async function storedMatch() {
        const [row] = await db
            .select()
            .from(matches)
            .where(eq(matches.providerMatchId, String(providerMatchId)));
        return row;
    }

    async function storedCommentary() {
        const match = await storedMatch();
        return db
            .select()
            .from(commentary)
            .where(eq(commentary.matchId, match.id))
            .orderBy(asc(commentary.sequence));
    }

    // One poll of the provider. The free tier sends no `minute`.
    async function poll({ home, away, lastUpdated }) {
        const body = {
            matches: [{
                id: providerMatchId,
                utcDate: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
                status: 'IN_PLAY',
                lastUpdated,
                homeTeam: { name: 'Arsenal FC', shortName: 'Arsenal' },
                awayTeam: { name: 'Chelsea FC', shortName: 'Chelsea' },
                score: { fullTime: { home, away }, halfTime: { home: null, away: null } },
            }],
        };
        vi.stubGlobal('fetch', (url, init) =>
            String(url).startsWith('https://api.football-data.org/')
                ? Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
                : realFetch(url, init)
        );
        await runLiveIngest({ apiKey: 'test-key', apiUrl, record: false, maxPollCycles: 1 });
    }

    it('stores and broadcasts the new score after a goal', async () => {
        await poll({ home: 0, away: 0, lastUpdated: '2026-12-25T15:00:00Z' });
        await poll({ home: 1, away: 0, lastUpdated: '2026-12-25T15:20:00Z' });

        expect(await storedMatch()).toMatchObject({ homeScore: 1, awayScore: 0, status: 'live' });
        expect(broadcastScoreUpdate).toHaveBeenLastCalledWith(
            expect.any(Number),
            expect.objectContaining({ homeScore: 1, awayScore: 0 })
        );
    });

    it('adds one line for a goal, and none for polls where only lastUpdated changed', async () => {
        await poll({ home: 0, away: 0, lastUpdated: '2026-12-25T15:00:00Z' });
        await poll({ home: 0, away: 0, lastUpdated: '2026-12-25T15:10:00Z' });
        await poll({ home: 1, away: 0, lastUpdated: '2026-12-25T15:20:00Z' });
        await poll({ home: 1, away: 0, lastUpdated: '2026-12-25T15:21:00Z' });

        const lines = await storedCommentary();
        expect(lines.map((line) => line.message)).toEqual([
            '[Event-based] SCORE UPDATE: Arsenal 1 - 0 Chelsea.',
        ]);
        expect(lines[0].minute).toBeNull();
        expect(broadcastScoreUpdate).toHaveBeenCalledTimes(1);
    });
});
