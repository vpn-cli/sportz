import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'http';

const { insertedMatches, ingested } = vi.hoisted(() => ({ insertedMatches: [], ingested: [] }));

vi.mock('../src/db/db.js', () => ({
    db: {
        insert: () => ({
            values: (values) => {
                insertedMatches.push(values);
                return { returning: async () => [{ id: 1, ...values }] };
            },
        }),
    },
    withDbRetry: (fn) => fn(),
    handleDbError: (res) => res.status(500).end(),
}));
vi.mock('../src/ingestor/ingest-service.js', () => ({
    ingestEvent: async (event) => {
        ingested.push(event);
        return { isDuplicate: false, commentary: { id: 1, ...event } };
    },
}));

import { matchRouter } from '../src/routes/matches.js';
import { commentaryRouter } from '../src/routes/commentary.js';
import { ingestEventViaApi, resolveMatchForProvider } from '../src/ingestor/match-resolver.js';

const KEY = 'a-test-key-that-is-used-nowhere-else';
const MATCH = {
    sport: 'football',
    homeTeam: 'Neon FC',
    awayTeam: 'Pixel United',
    startTime: '2026-12-26T10:00:00.000Z',
    endTime: '2026-12-26T12:00:00.000Z',
};

describe('Admin key for what only the seeder and the live feed do', () => {
    let server;
    let baseUrl;

    beforeEach(async () => {
        insertedMatches.length = 0;
        ingested.length = 0;
        vi.stubEnv('ADMIN_API_KEY', KEY);

        const app = express();
        app.use(express.json());
        app.use('/matches', matchRouter);
        app.use('/matches/:id/commentary', commentaryRouter);
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        await new Promise((resolve) => server.close(resolve));
    });

    async function post(path, body, headers = {}) {
        const res = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    }

    describe('POST /matches', () => {
        it('makes a match with the right key', async () => {
            expect((await post('/matches', MATCH, { 'X-Admin-Key': KEY })).status).toBe(201);
            expect(insertedMatches).toHaveLength(1);
        });

        it.each([['no key', {}], ['a wrong key', { 'X-Admin-Key': 'wrong' }]])('refuses %s', async (_name, headers) => {
            expect(await post('/matches', MATCH, headers)).toEqual({
                status: 403,
                body: { error: 'Admin key required.' },
            });
            expect(insertedMatches).toHaveLength(0);
        });

        it.each([undefined, ''])('refuses everybody while the server has no key (%j)', async (none) => {
            vi.stubEnv('ADMIN_API_KEY', none);
            for (const headers of [{}, { 'X-Admin-Key': '' }, { 'X-Admin-Key': 'undefined' }, { 'X-Admin-Key': KEY }]) {
                expect((await post('/matches', MATCH, headers)).status).toBe(403);
            }
        });
    });

    describe('POST /matches/:id/commentary', () => {
        // What EventSimulatorModal.tsx and the Auto-Sim in App.tsx send, for a visitor without a key.
        it.each([
            ['a score event', { message: '⚽ GOAL by Neon FC! Score is now 1 - 0.', minute: 42, eventType: 'goal', team: 'Neon FC' }],
            ['own text', { message: 'Stunning save by the goalkeeper!', minute: 12, eventType: 'commentary' }],
            ['an Auto-Sim event', { message: 'SIX! Massive blow!', eventType: 'six', team: 'Neon FC', minute: 7, actor: 'Neon FC Batter' }],
        ])('takes %s from the page without a key', async (_name, payload) => {
            expect((await post('/matches/5/commentary', payload)).status).toBe(201);
            expect(ingested).toEqual([{ matchId: 5, ...payload }]);
        });

        it.each([
            ['status', 'finished'],
            ['score', { homeScore: 9, awayScore: 0 }],
            ['provider', 'football-data.org'],
            ['providerEventId', 'm1_status'],
            ['metadata', { status: 'finished' }],
        ])('takes "%s" only with the key', async (field, value) => {
            const payload = { message: 'Full time', minute: 90, [field]: value };
            expect(await post('/matches/5/commentary', payload)).toEqual({
                status: 403,
                body: { error: 'Admin key required.' },
            });
            expect(ingested).toHaveLength(0);

            expect((await post('/matches/5/commentary', payload, { 'X-Admin-Key': KEY })).status).toBe(201);
            expect(ingested).toEqual([{ matchId: 5, ...payload }]);
        });
    });

    it('the live feed sends the key with what it writes', async () => {
        const providerMatch = { id: 77, homeTeam: { name: 'Neon FC' }, awayTeam: { name: 'Pixel United' }, utcDate: MATCH.startTime };
        const list = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [] }));
        const match = await resolveMatchForProvider({ providerMatch, apiUrl: baseUrl });
        list.mockRestore();
        expect(match.id).toBe(1);
        expect(insertedMatches[0]).toMatchObject({ provider: 'football-data.org', providerMatchId: '77' });

        await ingestEventViaApi({
            apiUrl: baseUrl,
            eventPayload: { matchId: 1, message: 'Kick-off', minute: null, provider: 'football-data.org', status: 'IN_PLAY' },
        });
        expect(ingested).toHaveLength(1);
    });
});
