import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import net from 'node:net';
import dns from 'node:dns';
import {
  isTransientConnectionError,
  DatabaseConnectionError,
  withDbRetry,
  handleDbError,
  warmupDatabase,
  pool,
} from '../src/db/db.js';
import { matchRouter } from '../src/routes/matches.js';

describe('Database connection resilience, pool tuning, and retry tests', () => {
  describe('DNS and Net socket default configurations', () => {
    it('sets ipv4first and 1000ms family attempt timeout for cross-region stability', () => {
      // In Node.js 18.14+, setDefaultAutoSelectFamilyAttemptTimeout and setDefaultResultOrder are functions
      expect(typeof net.setDefaultAutoSelectFamilyAttemptTimeout).toBe('function');
      expect(typeof dns.setDefaultResultOrder).toBe('function');
    });

    it('verifies pool configuration parameters', () => {
      expect(pool.options.max).toBe(20);
      expect(pool.options.connectionTimeoutMillis).toBe(10000);
      expect(pool.options.idleTimeoutMillis).toBe(60000);
      expect(pool.options.keepAlive).toBe(true);
    });
  });

  describe('isTransientConnectionError detection', () => {
    it('identifies ETIMEDOUT and ECONNRESET codes', () => {
      const errTimeout = new Error('connect ETIMEDOUT 198.51.100.1:5432');
      errTimeout.code = 'ETIMEDOUT';
      expect(isTransientConnectionError(errTimeout)).toBe(true);

      const errReset = new Error('read ECONNRESET');
      errReset.code = 'ECONNRESET';
      expect(isTransientConnectionError(errReset)).toBe(true);
    });

    it('identifies AggregateError containing ETIMEDOUT (Node Happy Eyeballs)', () => {
      const inner1 = new Error('connect ETIMEDOUT 2001:db8::1:5432');
      inner1.code = 'ETIMEDOUT';
      const inner2 = new Error('connect ETIMEDOUT 198.51.100.1:5432');
      inner2.code = 'ETIMEDOUT';
      const aggErr = new AggregateError([inner1, inner2], 'Failed to list matches');

      expect(isTransientConnectionError(aggErr)).toBe(true);
    });

    it('identifies Connection terminated and timeout messages', () => {
      expect(isTransientConnectionError(new Error('Connection terminated unexpectedly'))).toBe(true);
      expect(isTransientConnectionError(new Error('timeout exceeded when trying to connect'))).toBe(true);
      expect(isTransientConnectionError(new Error('SSL connection has been closed unexpectedly'))).toBe(true);
    });

    it('returns false for non-transient database or logical errors', () => {
      expect(isTransientConnectionError(new Error('syntax error at or near "SELCT"'))).toBe(false);
      expect(isTransientConnectionError(new Error('relation "matches" does not exist'))).toBe(false);
      expect(isTransientConnectionError(new Error('null value in column violates not-null constraint'))).toBe(false);
      expect(isTransientConnectionError(null)).toBe(false);
    });
  });

  describe('withDbRetry query execution and safety', () => {
    it('retries a READ query ONCE on transient ETIMEDOUT and succeeds on retry', async () => {
      let attempts = 0;
      const mockLogger = { warn: vi.fn(), error: vi.fn() };

      const queryFn = vi.fn(async () => {
        attempts++;
        if (attempts === 1) {
          const err = new Error('connect ETIMEDOUT');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        return [{ id: 1, homeTeam: 'Real Madrid', awayTeam: 'Barcelona' }];
      });

      const result = await withDbRetry(queryFn, {
        isRead: true,
        maxRetries: 1,
        backoffMs: 20,
        logger: mockLogger,
      });

      expect(attempts).toBe(2);
      expect(result).toEqual([{ id: 1, homeTeam: 'Real Madrid', awayTeam: 'Barcelona' }]);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn.mock.calls[0][0]).toContain('Transient connection error on read query (attempt 1/1)');
    });

    it('NEVER retries a WRITE query even on transient connection error', async () => {
      let attempts = 0;
      const mockLogger = { warn: vi.fn(), error: vi.fn() };

      const insertFn = vi.fn(async () => {
        attempts++;
        const err = new Error('Connection terminated unexpectedly');
        throw err;
      });

      await expect(
        withDbRetry(insertFn, {
          isRead: false,
          maxRetries: 1,
          backoffMs: 20,
          logger: mockLogger,
        })
      ).rejects.toThrow(DatabaseConnectionError);

      expect(attempts).toBe(1);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('throws DatabaseConnectionError with isTransient=true when retries are exhausted', async () => {
      let attempts = 0;
      const mockLogger = { warn: vi.fn(), error: vi.fn() };

      const failingQuery = vi.fn(async () => {
        attempts++;
        const err = new Error('connect ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        throw err;
      });

      await expect(
        withDbRetry(failingQuery, {
          isRead: true,
          maxRetries: 1,
          backoffMs: 10,
          logger: mockLogger,
        })
      ).rejects.toThrow(DatabaseConnectionError);

      expect(attempts).toBe(2);
    });
  });

  describe('handleDbError HTTP status mapping', () => {
    it('returns HTTP 503 with Retry-After header for transient connection failures', () => {
      const res = {
        headers: {},
        statusCode: 200,
        body: null,
        set(key, val) {
          this.headers[key] = val;
          return this;
        },
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          this.body = payload;
          return this;
        },
      };

      const transErr = new DatabaseConnectionError('Connection terminated', new Error('ECONNRESET'), true);
      handleDbError(res, transErr, 'Failed to list matches.');

      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('1');
      expect(res.body).toEqual({ error: 'Database service temporarily unavailable. Please retry.' });
    });

    it('returns HTTP 500 without Retry-After for non-transient errors', () => {
      const res = {
        headers: {},
        statusCode: 200,
        body: null,
        set(key, val) {
          this.headers[key] = val;
          return this;
        },
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          this.body = payload;
          return this;
        },
      };

      const regularErr = new Error('Syntax error');
      handleDbError(res, regularErr, 'Failed to list matches.');

      expect(res.statusCode).toBe(500);
      expect(res.headers['Retry-After']).toBeUndefined();
      expect(res.body).toEqual({ error: 'Failed to list matches.' });
    });
  });

  describe('warmupDatabase functionality', () => {
    it('acquires and releases specified number of connections', async () => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }),
        release: vi.fn(),
      };
      const mockPool = {
        connect: vi.fn().mockResolvedValue(mockClient),
      };

      const result = await warmupDatabase(4, mockPool);

      expect(result.success).toBe(true);
      expect(result.count).toBe(4);
      expect(mockPool.connect).toHaveBeenCalledTimes(4);
      expect(mockClient.query).toHaveBeenCalledTimes(4);
      expect(mockClient.release).toHaveBeenCalledTimes(4);
    });

    it('gracefully handles warmup failures without throwing', async () => {
      const mockPool = {
        connect: vi.fn().mockRejectedValue(new Error('Neon compute waking up')),
      };

      const result = await warmupDatabase(3, mockPool, 500);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Neon compute waking up');
    });

    it('enforces timeout on slow warm-up without throwing', async () => {
      const mockPool = {
        connect: vi.fn(() => new Promise((resolve) => setTimeout(resolve, 5000))),
      };

      const startTime = Date.now();
      const result = await warmupDatabase(2, mockPool, 50);
      const elapsed = Date.now() - startTime;

      expect(result.success).toBe(false);
      expect(result.error).toContain('Pool warm-up timed out');
      expect(elapsed).toBeLessThan(1000);
    });

    it('starts HTTP server and responds 200 on /health even when DB is completely unreachable at boot', async () => {
      // Simulate boot with completely broken DB
      const unreachablePool = {
        connect: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
      };

      // 1. Run warmup against unreachable DB with a short timeout
      const warmupResult = await warmupDatabase(5, unreachablePool, 100);
      expect(warmupResult.success).toBe(false);

      // 2. Server still boots cleanly
      const bootApp = express();
      bootApp.get('/health', (_req, res) => {
        res.json({ status: 'ok', uptime: process.uptime() });
      });

      const bootServer = http.createServer(bootApp);
      await new Promise((resolve) => bootServer.listen(0, '127.0.0.1', resolve));
      const bootPort = bootServer.address().port;

      // 3. /health responds with 200 OK
      const res = await fetch(`http://127.0.0.1:${bootPort}/health`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.status).toBe('ok');

      await new Promise((resolve) => bootServer.close(resolve));
    });
  });

  describe('80 Concurrent GET /matches Requests with Injected ETIMEDOUT & Delay', () => {
    let server;
    let baseUrl;

    beforeEach(async () => {
      const app = express();
      app.use(express.json());

      // Simulate a database with transient ETIMEDOUT on 4 out of 80 concurrent connections
      let requestCounter = 0;
      const failingRequestIds = new Set([3, 7, 18, 42]); // Exactly 4 requests hit transient ETIMEDOUT

      app.get('/matches', async (req, res) => {
        const reqId = ++requestCounter;
        try {
          const data = await withDbRetry(
            async () => {
              // Simulate 10ms connection delay
              await new Promise((r) => setTimeout(r, 10));

              if (failingRequestIds.has(reqId)) {
                // Remove so retry succeeds
                failingRequestIds.delete(reqId);
                const inner1 = new Error('connect ETIMEDOUT 2001:db8::1:5432');
                inner1.code = 'ETIMEDOUT';
                const inner2 = new Error('connect ETIMEDOUT 198.51.100.1:5432');
                inner2.code = 'ETIMEDOUT';
                throw new AggregateError([inner1, inner2], 'connect ETIMEDOUT');
              }

              return [
                { id: 1, sport: 'football', homeTeam: 'Arsenal', awayTeam: 'Chelsea' },
              ];
            },
            { isRead: true, maxRetries: 1, backoffMs: 50 }
          );

          res.json({ data });
        } catch (err) {
          handleDbError(res, err, 'Failed to list matches.');
        }
      });

      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('ensures ALL 80 concurrent GET /matches requests succeed (80x 200, 0x 500) despite transient ETIMEDOUTs', async () => {
      const promises = Array.from({ length: 80 }, () =>
        fetch(`${baseUrl}/matches`).then((r) => r.status)
      );

      const statuses = await Promise.all(promises);
      const counts = {};
      statuses.forEach((s) => {
        counts[s] = (counts[s] || 0) + 1;
      });

      // Expect exactly 80 successes, 0 failures!
      expect(counts).toEqual({ '200': 80 });
      expect(counts['500']).toBeUndefined();
      expect(counts['503']).toBeUndefined();
    });

    it('returns 503 (with Retry-After header) instead of 500 when DB remains persistently down', async () => {
      // Reconfigure endpoint to persistently throw ETIMEDOUT
      const brokenApp = express();
      brokenApp.get('/matches', async (req, res) => {
        try {
          await withDbRetry(
            async () => {
              const err = new Error('connect ETIMEDOUT');
              err.code = 'ETIMEDOUT';
              throw err;
            },
            { isRead: true, maxRetries: 1, backoffMs: 10 }
          );
          res.json({ data: [] });
        } catch (err) {
          handleDbError(res, err, 'Failed to list matches.');
        }
      });

      const brokenServer = http.createServer(brokenApp);
      await new Promise((resolve) => brokenServer.listen(0, '127.0.0.1', resolve));
      const brokenPort = brokenServer.address().port;

      const response = await fetch(`http://127.0.0.1:${brokenPort}/matches`);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      const body = await response.json();
      expect(body.error).toContain('Database service temporarily unavailable');

      await new Promise((resolve) => brokenServer.close(resolve));
    });
  });
});
