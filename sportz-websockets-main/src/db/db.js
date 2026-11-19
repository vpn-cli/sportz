import './bootstrap-env.js';
import net from 'node:net';
import dns from 'node:dns';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { assertSafeTestDatabaseUrl, isTestOrBenchmarkEnv } from './guard.js';

// 1. Prioritize IPv4 addresses during DNS resolution.
// Node.js v17+ defaults to 'verbatim', which can attempt IPv6 first. In multi-cloud / container
// environments like Render communicating with AWS/Neon, IPv6 routes can stall or fail to route,
// resulting in slow lookups or transient ETIMEDOUT errors during connection setup.
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

// 2. Increase Happy Eyeballs (RFC 8305) dual-stack attempt timeout from Node's default 250ms to 1000ms.
// Cross-region TLS and TCP connections (e.g. Render Oregon -> Neon AWS us-east-2) experience ~70-150ms
// round-trip latency. Node's 250ms default prematurely aborts the connection attempt under slight latency
// or packet queueing during pool expansion bursts, throwing AggregateError [ETIMEDOUT].
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(1000);
}

if (isTestOrBenchmarkEnv()) {
  assertSafeTestDatabaseUrl(process.env.DATABASE_URL, {
    context:
      process.env.SPORTZ_BENCHMARK === '1' || process.env.BENCHMARK_BYPASS_ARCJET === '1'
        ? 'benchmarks'
        : 'tests',
  });
}

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not defined');
}

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 60000,
  keepAlive: true,
});

pool.on('error', (err) => {
  console.error('🚨 [Database] Unexpected error on idle pg client in pool:', err);
});

export const db = drizzle(pool);

/**
 * Checks whether an error is a transient TCP/network connection failure.
 */
export function isTransientConnectionError(err) {
  if (!err) return false;

  const code = err.code || err.cause?.code;
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EAI_AGAIN' || code === 'EPIPE') {
    return true;
  }

  const message = `${err.message || ''} ${err.cause?.message || ''}`;
  if (
    message.includes('Connection terminated') ||
    message.includes('ETIMEDOUT') ||
    message.includes('ECONNRESET') ||
    message.includes('timeout exceeded when trying to connect') ||
    message.includes('connection timeout') ||
    message.includes('SSL connection has been closed unexpectedly')
  ) {
    return true;
  }

  // Handle AggregateError (Node.js Happy Eyeballs wraps multiple failed attempts)
  if (Array.isArray(err.errors)) {
    return err.errors.some(isTransientConnectionError);
  }
  if (Array.isArray(err.cause?.errors)) {
    return err.cause.errors.some(isTransientConnectionError);
  }

  return false;
}

export class DatabaseConnectionError extends Error {
  constructor(message, cause, isTransient = true) {
    super(message, { cause });
    this.name = 'DatabaseConnectionError';
    this.isTransient = isTransient;
  }
}

/**
 * Retries transient connection errors ONCE for READ queries only.
 * Never retries writes to avoid duplicate mutations.
 * If retries fail or query fails with a transient error, throws DatabaseConnectionError.
 */
export async function withDbRetry(operationFn, options = {}) {
  const {
    isRead = true,
    maxRetries = isRead ? 1 : 0,
    backoffMs = 300,
    logger = console,
  } = options;

  const effectiveMaxRetries = isRead ? maxRetries : 0;
  let attempt = 0;

  while (true) {
    try {
      return await operationFn();
    } catch (err) {
      attempt++;
      const isTransient = isTransientConnectionError(err);

      if (isRead && isTransient && attempt <= effectiveMaxRetries) {
        logger.warn(
          `⚠️ [Database] Transient connection error on read query (attempt ${attempt}/${effectiveMaxRetries}); retrying in ${backoffMs}ms: ${err.message || err}`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      if (isTransient) {
        throw new DatabaseConnectionError(
          `Database connection unavailable: ${err.message || 'transient error'}`,
          err,
          true
        );
      }

      throw err;
    }
  }
}

/**
 * Handles database errors in Express routes.
 * Transient connection errors return 503 Service Unavailable with Retry-After header.
 * Non-transient errors return 500 Internal Server Error.
 */
export function handleDbError(res, err, defaultMessage = 'Internal server error') {
  if (err instanceof DatabaseConnectionError || err?.isTransient || isTransientConnectionError(err)) {
    console.error(`🚨 [Database] Service temporarily unavailable (${err.message}):`, err);
    res.set('Retry-After', '1');
    return res.status(503).json({ error: 'Database service temporarily unavailable. Please retry.' });
  }

  console.error(defaultMessage, err);
  return res.status(500).json({ error: defaultMessage });
}

/**
 * Warms up the pool at server boot by acquiring and releasing a few connections.
 * Enforces a strict timeout (default 5s). If the database is cold, down, or times out,
 * logs a loud warning and returns gracefully so startup is NEVER blocked.
 */
export async function warmupDatabase(connectionCount = 5, poolInstance = pool, timeoutMs = 5000) {
  const count = Math.min(Math.max(1, connectionCount), 20);
  console.log(`🔥 [Database] Warming up connection pool (${count} connections, timeout=${timeoutMs}ms)...`);
  const clients = [];

  const warmupPromise = (async () => {
    for (let i = 0; i < count; i++) {
      clients.push(poolInstance.connect());
    }
    const acquiredClients = await Promise.all(clients);
    await Promise.all(acquiredClients.map((client) => client.query('SELECT 1')));

    for (const client of acquiredClients) {
      client.release();
    }
    return acquiredClients.length;
  })();

  const timeoutPromise = new Promise((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Pool warm-up timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  try {
    const warmedCount = await Promise.race([warmupPromise, timeoutPromise]);
    console.log(`✅ [Database] Pool warmed successfully with ${warmedCount} active connections.`);
    return { success: true, count: warmedCount };
  } catch (err) {
    console.warn(
      `🚨 [Database] Pool warm-up failed or timed out (${err.message}). Starting server anyway (fail-open startup).`
    );
    for (const clientPromise of clients) {
      Promise.resolve(clientPromise)
        .then((client) => {
          try {
            client.release();
          } catch {}
        })
        .catch(() => {});
    }
    return { success: false, error: err.message };
  }
}
