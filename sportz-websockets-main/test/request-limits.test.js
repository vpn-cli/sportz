import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { WebSocket } from 'ws';
import { securityMiddleware } from '../src/arcjet.js';
import { attachWebSocketServer } from '../src/ws/server.js';

const quiet = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

// What the page does in ten seconds: it asks for the matches every 5 seconds (useMatchData.ts),
// and the Auto-Sim sends two changes every 6 seconds (App.tsx).
const PAGE = { reads: 2, writes: 4 };

describe('The own request limits of the server', () => {
    let server;
    let baseUrl;
    let logger;

    // Without a client, Arcjet does nothing, as with a missing key.
    async function start(options = {}) {
        logger = quiet();
        const app = express();
        app.use(securityMiddleware({ client: null, trustProxy: true, logger, ...options }));
        app.all('/matches', (_req, res) => res.json({ ok: true }));
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }

    // Sends all requests at once and gives how many got each status.
    async function send(count, { address = '198.51.100.60', method = 'GET', headers = {} } = {}) {
        const statuses = {};
        const one = async () => {
            const res = await fetch(`${baseUrl}/matches`, {
                method,
                headers: { 'X-Forwarded-For': address, ...headers },
            });
            await res.arrayBuffer();
            statuses[res.status] = (statuses[res.status] || 0) + 1;
        };
        for (let left = count; left > 0; left -= 50) await Promise.all(Array.from({ length: Math.min(50, left) }, one));
        return statuses;
    }

    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    it('works without Arcjet: refuses a flood, but only from that address, and only for a while', async () => {
        await start();
        expect(await send(700)).toEqual({ 200: 600, 429: 100 });
        expect(await send(5, { address: '198.51.100.61' })).toEqual({ 200: 5 });
        expect(logger.warn).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(10_000);
        expect(await send(5)).toEqual({ 200: 5 });
    });

    it('works while Arcjet has an outage', async () => {
        const protect = async () => ({ conclusion: 'ERROR', isErrored: () => true, isDenied: () => false, results: [] });
        await start({ client: { protect } });
        expect(await send(610)).toEqual({ 200: 600, 429: 10 });
    });

    it('allows fewer changes than reads', async () => {
        await start();
        expect(await send(110, { method: 'POST' })).toEqual({ 200: 100, 429: 10 });
        expect(await send(10)).toEqual({ 200: 10 });
    });

    it('has room for 200 open pages and 20 Auto-Sims, even if all of them look like one address', async () => {
        await start();
        expect(await send(200 * PAGE.reads)).toEqual({ 200: 400 });
        expect(await send(20 * PAGE.writes, { method: 'POST' })).toEqual({ 200: 80 });
    });

    it('does not count the seeder and the live feed, which send the admin key', async () => {
        vi.stubEnv('ADMIN_API_KEY', 'key-of-the-seeder');
        const protect = vi.fn();
        await start({ client: { protect } });
        expect(await send(150, { method: 'POST', headers: { 'X-Admin-Key': 'key-of-the-seeder' } })).toEqual({ 200: 150 });
        expect(protect).not.toHaveBeenCalled();
    });

    it('refuses a flood of new WebSocket connections from one address', async () => {
        server = http.createServer();
        attachWebSocketServer(server, {
            enableRedis: false,
            knownMatchIds: [],
            wsArcjetClient: null,
            trustProxy: true,
            maxUpgrades: 2,
            arcjetLogger: quiet(),
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        const connect = (address) => new Promise((resolve) => {
            const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`, {
                headers: { 'x-forwarded-for': address },
            });
            client.on('open', () => { client.terminate(); resolve(101); });
            client.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
            client.on('error', () => {});
        });
        expect(await connect('198.51.100.62')).toBe(101);
        expect(await connect('198.51.100.62')).toBe(101);
        expect(await connect('198.51.100.62')).toBe(429);
        expect(await connect('198.51.100.63')).toBe(101);

        vi.advanceTimersByTime(10_000);
        expect(await connect('198.51.100.62')).toBe(101);
    });
});

describe('What the server says at the start about Arcjet', () => {
    async function startLines(env) {
        vi.resetModules();
        const defaults = { NODE_ENV: 'production', ARCJET_KEY: '', ARCJET_ENV: '', ARCJET_MODE: '' };
        for (const [name, value] of Object.entries({ ...defaults, ...env })) vi.stubEnv(name, value);
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'info').mockImplementation(() => {});
        await import('../src/arcjet.js');
        return error.mock.calls.map((call) => call.join(' '));
    }

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it('one clear error on a live server when the key is missing', async () => {
        const lines = await startLines({});
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('blocks no requests: ARCJET_KEY is missing');
    });

    it('one clear error on a live server when the mode only watches', async () => {
        const lines = await startLines({ ARCJET_KEY: 'ajkey_test', ARCJET_ENV: 'development' });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('blocks no requests: the mode is DRY_RUN');
        expect(lines[0]).toContain('ARCJET_ENV=development');
        expect(lines[0]).not.toContain('ajkey_test');
    });

    it('no error when Arcjet is on, or on a developer PC', async () => {
        expect(await startLines({ ARCJET_KEY: 'ajkey_test' })).toEqual([]);
        expect(await startLines({ NODE_ENV: 'development' })).toEqual([]);
    });
});
