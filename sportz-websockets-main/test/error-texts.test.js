import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'http';
import { WebSocket } from 'ws';

const DB_ERROR = 'Failed query: insert into "matches" ... password authentication failed at db.internal';

vi.mock('ioredis', () => ({
    default: class {
        on() {}
        async connect() {}
        duplicate() { return this; }
    },
}));
vi.mock('../src/db/db.js', () => {
    const fail = () => { throw new Error(DB_ERROR); };
    return { db: { insert: fail, select: fail }, withDbRetry: (fn) => fn(), handleDbError: vi.fn() };
});

import { matchRouter } from '../src/routes/matches.js';
import { attachWebSocketServer } from '../src/ws/server.js';
import { initRedis } from '../src/redis/redis.js';

describe('Answers and logs do not show what is inside the server', () => {
    let server;

    async function listen(app) {
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        return server.address().port;
    }

    afterEach(async () => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        server?.closeAllConnections();
        if (server) await new Promise((resolve) => server.close(resolve));
        server = null;
    });

    it('a match that could not be made', async () => {
        vi.stubEnv('ADMIN_API_KEY', 'key');
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const app = express().use(express.json()).use('/matches', matchRouter);
        const port = await listen(app);

        const res = await fetch(`http://127.0.0.1:${port}/matches`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'key' },
            body: JSON.stringify({
                sport: 'football', homeTeam: 'A', awayTeam: 'B',
                startTime: '2026-12-26T10:00:00Z', endTime: '2026-12-26T12:00:00Z',
            }),
        });
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Failed to create match.' });
        expect(String(log.mock.calls[0][1])).toContain(DB_ERROR); // the owner still sees it
    });

    it('a replay that failed', async () => {
        vi.stubEnv('DATABASE_URL', 'postgresql://127.0.0.1:1/none');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const port = await listen();
        attachWebSocketServer(server, { enableRedis: false, knownMatchIds: [1] });

        const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const answer = new Promise((resolve) => client.on('message', (data) => {
            const message = JSON.parse(data.toString());
            if (message.type === 'error') resolve(message);
        }));
        await new Promise((resolve) => client.on('open', resolve));
        client.send(JSON.stringify({ type: 'client_replay', matchId: 1 }));
        const message = await answer;
        client.terminate();
        expect(message).toEqual({
            type: 'error',
            code: 'replay_failed',
            message: 'The replay did not work. Please try again.',
        });
    });

    it('the log names the Redis server without its password', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await initRedis({ redisUrl: 'rediss://default:top-secret@cache.example.com:6380/0' });
        const text = log.mock.calls.flat().join('\n');
        expect(text).toContain('cache.example.com:6380');
        expect(text).not.toContain('top-secret');
    });
});
