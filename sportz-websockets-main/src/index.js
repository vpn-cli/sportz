import './db/bootstrap-env.js';

try {
    const { default: AgentAPI } = await import("apminsight");
    AgentAPI.config();
} catch (e) {
    // APM Insight is optional; fail gracefully if unavailable
}

import express from 'express';
import http from 'http';
import { randomBytes } from 'crypto';
import cors from 'cors';
import { monitorEventLoopDelay } from 'perf_hooks';

const eventLoopMonitor = monitorEventLoopDelay({ resolution: 10 });
eventLoopMonitor.enable();
import { matchRouter } from "./routes/matches.js";
import {
    attachWebSocketServer,
    getCheckMatchExistsQueryCount,
    resetCheckMatchExistsQueryCount,
    getGapReplayDbQueryCount,
    resetGapReplayDbQueryCount,
    getActiveClientReplaysCount,
    getLastQueryTiming,
} from "./ws/server.js";
import {
    securityMiddleware,
    debugIpMiddleware,
    getArcjetErrorStats,
    isBenchmarkBypassEnabled,
    isLocalhostIp,
    getClientIp,
} from "./arcjet.js";
import { hasAdminKey } from "./admin-key.js";
import { commentaryRouter } from "./routes/commentary.js";
import { MAX_BODY } from "./limits.js";
import { isAllowedOrigin } from "./origins.js";
import { initRedis } from "./redis/redis.js";
import { db, pool, warmupDatabase } from "./db/db.js";
import { createDemoEvents } from "./demo/demo-events.js";

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
const server = http.createServer(app);

if (process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1') {
    app.set('trust proxy', 1);
}

app.use(cors({
    origin: (origin, done) => done(null, isAllowedOrigin(origin)),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
}));
app.use(express.json({ limit: MAX_BODY }));
app.use(debugIpMiddleware());

app.get('/', (req, res) => {
    res.send('Hello from Sportz Express server!');
});

app.get('/config', (req, res) => {
    const rawDataSource = (process.env.DATA_SOURCE || 'simulated').toLowerCase();
    // Football-data.org's free tier provides delayed scores per its pricing/policy.
    const isDelayed = rawDataSource === 'live' || rawDataSource === 'delayed';
    const dataSource = isDelayed ? 'delayed' : rawDataSource;
    res.json({
        dataSource,
        rawDataSource,
        isDelayed,
        provider: 'football-data.org',
        providerName: 'Football-Data.org',
        attribution: 'Football data provided by football-data.org',
        attributionUrl: 'https://www.football-data.org/',
        documentedLimits: '10 requests/minute',
    });
});

// A visitor could spoil the measurements with the reset switches below.
const mayReset = (req) => isLocalhostIp(getClientIp(req)) || hasAdminKey(req);

let lastCpuUsage = process.cpuUsage();
let lastCpuTime = Date.now();

app.get('/health', (req, res) => {
    const mem = process.memoryUsage();
    const currentCpu = process.cpuUsage();
    const currentTime = Date.now();
    const elapsedMs = Math.max(1, currentTime - lastCpuTime);
    const userDiffMs = (currentCpu.user - lastCpuUsage.user) / 1000;
    const sysDiffMs = (currentCpu.system - lastCpuUsage.system) / 1000;
    const cpuPercent = Number((((userDiffMs + sysDiffMs) / elapsedMs) * 100).toFixed(1));

    lastCpuUsage = currentCpu;
    lastCpuTime = currentTime;

    if (req.query.resetQueries === '1' && mayReset(req)) {
        resetCheckMatchExistsQueryCount();
        resetGapReplayDbQueryCount();
    }
    if (typeof global.gc === 'function' && req.query.gc === '1' && mayReset(req)) {
        global.gc();
    }

    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        cpuPercent,
        dbQueriesFired: getCheckMatchExistsQueryCount(),
        gapReplayDbQueriesFired: getGapReplayDbQueryCount(),
        activeClientReplays: getActiveClientReplaysCount(),
        lastQueryDurationMs: getLastQueryTiming().queryDurationMs,
        eventLoopDelay: {
            maxMs: Number((eventLoopMonitor.max / 1e6).toFixed(2)),
            p99Ms: Number((eventLoopMonitor.percentile(99) / 1e6).toFixed(2)),
            p50Ms: Number((eventLoopMonitor.percentile(50) / 1e6).toFixed(2)),
            meanMs: Number((eventLoopMonitor.mean / 1e6).toFixed(2)),
        },
        memory: {
            rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
            heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
            heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
        },
        arcjetErrors: getArcjetErrorStats(),
        uptime: process.uptime(),
    });
});

app.get('/event-loop-stats', (req, res) => {
    const stats = {
        minMs: Number((eventLoopMonitor.min / 1e6).toFixed(2)),
        maxMs: Number((eventLoopMonitor.max / 1e6).toFixed(2)),
        meanMs: Number((eventLoopMonitor.mean / 1e6).toFixed(2)),
        p50Ms: Number((eventLoopMonitor.percentile(50) / 1e6).toFixed(2)),
        p95Ms: Number((eventLoopMonitor.percentile(95) / 1e6).toFixed(2)),
        p99Ms: Number((eventLoopMonitor.percentile(99) / 1e6).toFixed(2)),
    };
    // Reset after reading, so that the answer covers the time since the last reset.
    if (req.query.reset === '1' && mayReset(req)) {
        eventLoopMonitor.reset();
    }
    res.json(stats);
});

app.use(securityMiddleware());

app.use('/matches', matchRouter);
app.use('/matches/:id/commentary', commentaryRouter);

if (process.env.ENABLE_REDIS !== 'false' && (process.env.REDIS_URL || process.env.ENABLE_REDIS === 'true')) {
    await initRedis({ redisUrl: process.env.REDIS_URL });
}

const hub = attachWebSocketServer(server);
const { broadcastMatchCreated, broadcastCommentary, broadcastScoreUpdate } = hub;
app.locals.broadcastMatchCreated = broadcastMatchCreated;
app.locals.broadcastCommentary = broadcastCommentary;
app.locals.broadcastScoreUpdate = broadcastScoreUpdate;

if (isBenchmarkBypassEnabled()) {
    app.post('/benchmark/broadcast-all', (req, res) => {
        const payload = req.body && Object.keys(req.body).length > 0 ? req.body : {
            matchId: 1,
            sport: 'football',
            homeTeam: 'Real Madrid',
            awayTeam: 'Barcelona',
            homeScore: 2,
            awayScore: 1,
            period: '2nd-half',
            minute: 78,
            status: 'live',
            lastEvent: 'Goal scored by Jude Bellingham from 22 yards out assisted by Vinicius Jr.',
            stats: {
                possession: [48, 52],
                shots: [12, 15],
                shotsOnTarget: [5, 7],
                corners: [4, 6],
                fouls: [8, 11]
            }
        };

        if (app.locals.broadcastScoreUpdate) {
            app.locals.broadcastScoreUpdate(payload.matchId || 1, payload);
        }
        res.json({ ok: true, serverSentAt: Date.now() });
    });
}

// Fixed texts: the error page of Express can show file paths and lines of code.
app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large.' });
    if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: 'The request could not be read.' });
    }
    console.error('Request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

try {
    await warmupDatabase(5, pool, 5000);
} catch (warmupErr) {
    console.warn(`🚨 [Database] Unexpected warmupDatabase rejection (continuing boot):`, warmupErr?.message || warmupErr);
}

server.listen(PORT, HOST, async () => {
    const baseUrl = HOST === '0.0.0.0' ? `http://localhost:${PORT}` : `http://${HOST}:${PORT}`;

    console.log(`Server is running on ${baseUrl}`);
    console.log(`WebSocket Server is running on ${baseUrl.replace('http', 'ws')}/ws`);

    if (process.env.AUTO_SEED === 'true' || process.env.AUTO_SEED === '1') {
        const { spawn } = await import('child_process');
        console.log("Starting background seed worker (AUTO_SEED enabled)...");
        // The seeder needs an admin key. Without one set, a new secret for this run is enough.
        process.env.ADMIN_API_KEY ||= randomBytes(32).toString('hex');
        spawn('node', ['src/seed/seed.js'], {
            env: { ...process.env, API_URL: `http://127.0.0.1:${PORT}` },
            stdio: 'inherit'
        });
    } else {
        console.log("Background seed worker disabled by default (opt-in via AUTO_SEED=true or 'npm run seed').");
    }

    if (process.env.DEMO_EVENTS === 'true' || process.env.DEMO_EVENTS === '1') {
        console.log('Demo events enabled: invented matches play while someone has them open.');
        createDemoEvents({ db, hub }).start();
    }
});
