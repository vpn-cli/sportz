import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';

const { pool, warmups } = vi.hoisted(() => ({
    pool: { name: 'the app pool' },
    warmups: [],
}));

vi.mock('apminsight', () => ({ default: { config() {} } }));
vi.mock('../src/db/db.js', () => ({
    db: {},
    pool,
    warmupDatabase: async (...args) => { warmups.push(args); },
    withDbRetry: (fn) => fn(),
    handleDbError: (res) => res.status(500).end(),
}));

describe('Server start (src/index.js)', () => {
    let server;

    beforeAll(async () => {
        vi.stubEnv('PORT', '0');
        vi.stubEnv('HOST', '127.0.0.1');
        vi.stubEnv('ENABLE_REDIS', 'false');
        vi.stubEnv('AUTO_SEED', 'false');

        const createServer = vi.spyOn(http, 'createServer');
        await import('../src/index.js');
        server = createServer.mock.results[0].value;
        if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    }, 60000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        if (server) await new Promise((resolve) => server.close(resolve));
    });

    it('warms up the database pool', () => {
        expect(warmups).toEqual([[5, pool, 5000]]);
    });
});
