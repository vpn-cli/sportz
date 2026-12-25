import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import http from 'http';

const { pool, warmups, demoStarts, started, loopMonitor } = vi.hoisted(() => {
    // Stand-in for perf_hooks' histogram: reset() empties it, as the real one does.
    const loopMonitor = {
        lagNs: 0,
        enable() {},
        reset() { this.lagNs = 0; },
        get min() { return this.lagNs; },
        get max() { return this.lagNs; },
        get mean() { return this.lagNs; },
        percentile() { return this.lagNs; },
    };
    return {
        pool: { name: 'the app pool' },
        warmups: [],
        demoStarts: [],
        started: [],
        loopMonitor,
    };
});

const { counters } = vi.hoisted(() => ({ counters: { resets: 0 } }));
vi.mock('../src/ws/server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resetCheckMatchExistsQueryCount: () => { counters.resets++; },
}));
vi.mock('apminsight', () => ({ default: { config() {} } }));
vi.mock('perf_hooks', async (importOriginal) => ({
    ...(await importOriginal()),
    monitorEventLoopDelay: () => loopMonitor,
}));
vi.mock('../src/db/db.js', () => ({
    db: {},
    pool,
    warmupDatabase: async (...args) => { warmups.push(args); },
    withDbRetry: (fn) => fn(),
    handleDbError: (res) => res.status(500).end(),
}));
vi.mock('child_process', async (importOriginal) => ({
    ...(await importOriginal()),
    spawn: (command, args, options) => { started.push({ args, env: options.env }); },
}));
vi.mock('../src/demo/demo-events.js', () => ({
    createDemoEvents: ({ hub }) => ({ start: () => demoStarts.push(hub) }),
}));

async function startServer(env = {}) {
    vi.resetModules();
    const defaults = { PORT: '0', HOST: '127.0.0.1', ENABLE_REDIS: 'false', AUTO_SEED: 'false', DEMO_EVENTS: undefined };
    for (const [name, value] of Object.entries({ ...defaults, ...env })) vi.stubEnv(name, value);

    const createServer = vi.spyOn(http, 'createServer');
    await import('../src/index.js');
    const server = createServer.mock.results.at(-1).value;
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return server;
}

const stopServer = (server) => new Promise((resolve) => server.close(resolve));

describe('Server start (src/index.js)', () => {
    let server;
    let baseUrl;

    beforeAll(async () => {
        server = await startServer();
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }, 60000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        if (server) await stopServer(server);
    });

    it('warms up the database pool', () => {
        expect(warmups).toEqual([[5, pool, 5000]]);
    });

    it('plays demo events only when DEMO_EVENTS is on', async () => {
        expect(demoStarts).toEqual([]);

        await stopServer(await startServer({ DEMO_EVENTS: 'true' }));
        expect(demoStarts).toEqual([expect.objectContaining({ matchSubscribers: expect.any(Map) })]);
    }, 60000);

    describe('seeder started by the server', () => {
        const adminKeyOfSeeder = async (env) => {
            started.length = 0;
            await stopServer(await startServer({ AUTO_SEED: 'true', ...env }));
            await vi.waitFor(() => expect(started).toHaveLength(1));
            expect(started[0].args).toEqual(['src/seed/seed.js']);
            expect(started[0].env.ADMIN_API_KEY).toBe(process.env.ADMIN_API_KEY);
            return process.env.ADMIN_API_KEY;
        };

        it('gets the key of the server', async () => {
            expect(await adminKeyOfSeeder({ ADMIN_API_KEY: 'key-of-the-owner' })).toBe('key-of-the-owner');
        }, 60000);

        it('gets a new random key when the server has none, so that it works without any setting', async () => {
            const first = await adminKeyOfSeeder({ ADMIN_API_KEY: '' });
            const second = await adminKeyOfSeeder({ ADMIN_API_KEY: '' });
            expect(first).toMatch(/^[0-9a-f]{64}$/);
            expect(second).not.toBe(first);
        }, 60000);
    });

    it('refuses a request body that is far longer than any real one', async () => {
        const post = (message) => fetch(`${baseUrl}/matches/abc/commentary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, minute: 1 }),
        });
        expect((await post('x'.repeat(5_000))).status).toBe(400); // read: "abc" is no match number
        const tooLong = await post('x'.repeat(20_000));
        expect(tooLong.status).toBe(413);
        expect(await tooLong.json()).toEqual({ error: 'The request is too large.' });
    });

    it('answers a request that it cannot read with a fixed text, without file paths', async () => {
        const res = await fetch(`${baseUrl}/matches`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"sport":',
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'The request could not be read.' });
    });

    it('lets only the known pages read the answers in a browser', async () => {
        const allowed = async (origin) => {
            const res = await fetch(`${baseUrl}/health`, { headers: origin ? { Origin: origin } : {} });
            expect(res.status).toBe(200);
            return res.headers.get('access-control-allow-origin');
        };
        expect(await allowed('https://sportz-rho.vercel.app')).toBe('https://sportz-rho.vercel.app');
        expect(await allowed('http://localhost:3000')).toBe('http://localhost:3000');
        expect(await allowed('https://example.com')).toBeNull();
        expect(await allowed(null)).toBeNull();
    });

    it('lets the page change a score: the question that the browser asks first', async () => {
        const res = await fetch(`${baseUrl}/matches/1/score`, {
            method: 'OPTIONS',
            headers: {
                Origin: 'https://sportz-rho.vercel.app',
                'Access-Control-Request-Method': 'PATCH',
                'Access-Control-Request-Headers': 'content-type',
            },
        });
        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-origin')).toBe('https://sportz-rho.vercel.app');
        expect(res.headers.get('access-control-allow-methods')).toContain('PATCH');
        expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
    });

    describe('switches that empty a measure', () => {
        const visitor = { 'X-Forwarded-For': '198.51.100.40' };

        async function resets(headers) {
            counters.resets = 0;
            loopMonitor.lagNs = 42e6;
            const health = await fetch(`${baseUrl}/health?resetQueries=1&gc=1`, { headers });
            const stats = await fetch(`${baseUrl}/event-loop-stats?reset=1`, { headers });
            expect([health.status, (await health.json()).status]).toEqual([200, 'ok']);
            expect((await stats.json()).maxMs).toBe(42);
            return [counters.resets === 1, loopMonitor.lagNs === 0];
        }

        it('work on this PC and with the admin key, but not for a visitor', async () => {
            vi.stubEnv('TRUST_PROXY', 'true');
            vi.stubEnv('ADMIN_API_KEY', 'key-of-the-owner');
            expect(await resets({})).toEqual([true, true]);
            expect(await resets(visitor)).toEqual([false, false]);
            expect(await resets({ ...visitor, 'X-Admin-Key': 'key-of-the-owner' })).toEqual([true, true]);
            vi.stubEnv('TRUST_PROXY', undefined);
            vi.stubEnv('ADMIN_API_KEY', undefined);
        });
    });

    describe('GET /event-loop-stats', () => {
        const stats = async (query = '') => (await fetch(`${baseUrl}/event-loop-stats${query}`)).json();

        beforeEach(() => {
            loopMonitor.lagNs = 42e6;
        });

        it('with reset=1 returns what was measured, then empties the measure', async () => {
            expect(await stats('?reset=1')).toEqual({
                minMs: 42, maxMs: 42, meanMs: 42, p50Ms: 42, p95Ms: 42, p99Ms: 42,
            });
            expect(loopMonitor.lagNs).toBe(0);
        });

        it('without reset keeps the measure', async () => {
            expect((await stats()).maxMs).toBe(42);
            expect(loopMonitor.lagNs).toBe(42e6);
        });
    });
});
