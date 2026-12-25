import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import http from 'http';

const { pool, warmups, demoStarts, loopMonitor } = vi.hoisted(() => {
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
        loopMonitor,
    };
});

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
