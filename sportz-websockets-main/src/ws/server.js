import { WebSocket, WebSocketServer } from 'ws';
import {
    wsArcjet,
    isLocalhostIp,
    getClientIp,
    isTrustProxyEnabled,
    isDebugIpEnabled,
    buildProtectOptions,
    logArcjetDecisionIfNeeded,
    logArcjetError,
    logDebugIpIfEnabled,
    arcjetMode,
    isBenchmarkBypassEnabled,
} from "../arcjet.js";
import {
    HIGHEST_MATCH_ID_MS,
    MAX_CONNECTIONS,
    MAX_CONNECTIONS_PER_ADDRESS,
    MAX_IGNORED_MESSAGES,
    MAX_MESSAGE_BYTES,
    MAX_UPGRADES,
    MAX_WAITING_BYTES,
    MESSAGE_BURST,
    MESSAGES_PER_SECOND,
    addressKey,
    createRateLimiter,
} from "../limits.js";
import { isAllowedOrigin } from "../origins.js";
import {
    getMatchChannel,
    GLOBAL_CHANNEL,
    isRedisActive,
    getPublisher,
    getSubscriber,
    publishEvent,
    recordReactionInRedis,
    fetchReactionCountsFromRedis,
    getMatchReactionsKey,
} from "../redis/redis.js";

const ALLOWED_EMOJIS = ['🔥', '👏', '⚡', '❤️', '⚽', '🎯'];

function sendJson(socket, payload) {
    if (socket.readyState !== WebSocket.OPEN) return;

    socket.send(JSON.stringify(payload));
}

// False for a closed connection. A client that does not read is cut off here, because all
// messages that wait for it stay in the memory of the server.
function canReceive(socket) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount <= MAX_WAITING_BYTES) return true;
    socket.terminate();
    return false;
}

// Each socket has a store of messages that fills up again over time. False: ignore this message.
function takeMessage(socket) {
    const now = Date.now();
    const refill = ((now - socket.lastMessageAt) / 1000) * MESSAGES_PER_SECOND;
    socket.messagesLeft = Math.min(MESSAGE_BURST, socket.messagesLeft + refill);
    socket.lastMessageAt = now;
    if (socket.messagesLeft >= 1) {
        socket.messagesLeft -= 1;
        return true;
    }
    socket.ignoredMessages += 1;
    if (socket.ignoredMessages > MAX_IGNORED_MESSAGES) socket.terminate();
    return false;
}

function broadcastToAll(wss, payload) {
    const stamped = payload.serverTimestamp ? payload : { ...payload, serverTimestamp: Date.now() };
    if (process.env.BENCHMARK_LOOP_STRINGIFY === '1' || process.env.BENCHMARK_LOOP_STRINGIFY === 'true') {
        for (const client of wss.clients) {
            if (client.readyState !== WebSocket.OPEN) continue;
            client.send(JSON.stringify(stamped));
        }
        return;
    }
    const message = JSON.stringify(stamped);
    for (const client of wss.clients) {
        if (client.readyState !== WebSocket.OPEN) continue;

        client.send(message);
    }
}

function refuseUpgrade(socket, status) {
    socket.once('finish', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function parsePositiveInteger(val) {
    if (typeof val === 'number') {
        return Number.isInteger(val) && val > 0 ? val : null;
    }
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
        const num = Number(val.trim());
        return Number.isInteger(num) && num > 0 ? num : null;
    }
    return null;
}

let checkMatchExistsQueryCount = 0;
let gapReplayDbQueryCount = 0;
let activeClientReplaysCount = 0;
let lastQueryTiming = { queryDurationMs: 0 };

export function getLastQueryTiming() {
    return lastQueryTiming;
}

export function getCheckMatchExistsQueryCount() {
    return checkMatchExistsQueryCount;
}

export function resetCheckMatchExistsQueryCount() {
    checkMatchExistsQueryCount = 0;
}

export function getGapReplayDbQueryCount() {
    return gapReplayDbQueryCount;
}

export function resetGapReplayDbQueryCount() {
    gapReplayDbQueryCount = 0;
}

export function getActiveClientReplaysCount() {
    return activeClientReplaysCount;
}

export function resetActiveClientReplaysCount() {
    activeClientReplaysCount = 0;
}

export async function syncReactionDeltas({
    localReactionDeltas,
    activePub,
    matchReactions = null,
    onCorrectedTotals = null,
}) {
    if (!localReactionDeltas || localReactionDeltas.size === 0) return { syncedMatches: [], aborted: false };
    console.log(`🔄 [Redis Pub] Synchronizing ${localReactionDeltas.size} match reaction delta(s) to Redis...`);
    const syncedMatches = new Set();
    let syncAborted = false;

    for (const [matchId, deltas] of Array.from(localReactionDeltas.entries())) {
        if (syncAborted) break;
        const key = getMatchReactionsKey(matchId);
        for (const emoji of Object.keys(deltas)) {
            const count = deltas[emoji];
            if (count > 0) {
                try {
                    await activePub.hincrby(key, emoji, count);
                    // Delete delta ONLY after its own HINCRBY succeeds
                    deltas[emoji] -= count;
                    if (deltas[emoji] <= 0) {
                        delete deltas[emoji];
                    }
                    syncedMatches.add(matchId);
                } catch (err) {
                    console.error(`⚠️ [Reaction Sync] HINCRBY failed mid-sync for match ${matchId} emoji ${emoji}: ${err.message}`);
                    syncAborted = true;
                    break;
                }
            }
        }
        if (Object.keys(deltas).length === 0) {
            localReactionDeltas.delete(matchId);
        }
    }

    // After sync, fetch authoritative totals from Redis and send clients the corrected totals
    for (const matchId of syncedMatches) {
        try {
            const corrected = await fetchReactionCountsFromRedis(matchId, activePub);
            if (corrected) {
                if (matchReactions) {
                    matchReactions.set(matchId, { ...corrected });
                }
                if (typeof onCorrectedTotals === 'function') {
                    onCorrectedTotals(matchId, corrected);
                }
            }
        } catch (err) {
            console.error(`⚠️ [Reaction Sync] Failed to fetch/send corrected reaction counts for match ${matchId}: ${err.message}`);
        }
    }

    return { syncedMatches: Array.from(syncedMatches), aborted: syncAborted };
}

export function attachWebSocketServer(server, {
    heartbeatMs = 30000,
    maxSubscriptionsPerSocket = 50,
    maxConcurrentClientReplays = Number(process.env.MAX_CONCURRENT_CLIENT_REPLAYS || 5),
    knownMatchIds = null,
    matchExists = null,
    redisPub = null,
    redisSub = null,
    enableRedis = true,
    // A load test opens thousands of connections from one PC.
    maxConnections = isBenchmarkBypassEnabled() ? Infinity : MAX_CONNECTIONS,
    maxConnectionsPerAddress = MAX_CONNECTIONS_PER_ADDRESS,
    maxUpgrades = MAX_UPGRADES,
    wsArcjetClient = wsArcjet,
    trustProxy = undefined,
    debugIp = undefined,
    arcjetLogger = console,
} = {}) {
    const matchSubscribers = new Map();
    const matchReactions = new Map();
    const localReactionDeltas = new Map();
    const inFlightMatchLookups = new Map();
    const inFlightReplayQueries = new Map();
    const recentReplayCache = new Map();
    const negativeMatchIdsSet = new Set();
    const matchEventBuffer = new Map();
    const recentlyBroadcastSeq = new Map();

    // The type and the score are part of the key: a goal sends its commentary and its score
    // with one sequence number, and a corrected score can repeat the number of the first one.
    function broadcastKey(payload) {
        const seq = payload.data?.sequence ?? payload.data?.seq ?? payload.sequence ?? payload.seq;
        if (seq === undefined || seq === null) return null;
        return [payload.type, seq, payload.data?.homeScore, payload.data?.awayScore].join(':');
    }

    function wasBroadcastLocally(matchId, payload) {
        return Boolean(recentlyBroadcastSeq.get(matchId)?.has(broadcastKey(payload)));
    }

    function recordLocalBroadcast(matchId, payload) {
        const key = broadcastKey(payload);
        if (key === null) return;
        let set = recentlyBroadcastSeq.get(matchId);
        if (!set) {
            set = new Set();
            recentlyBroadcastSeq.set(matchId, set);
        }
        set.add(key);
        if (set.size > 500) {
            const first = set.values().next().value;
            set.delete(first);
        }
    }

    const activePub = enableRedis ? (redisPub || getPublisher()) : null;
    const activeSub = enableRedis ? (redisSub || getSubscriber()) : null;

    function localBroadcastToMatch(matchId, payload) {
        const subscribers = matchSubscribers.get(matchId);
        if (!subscribers || subscribers.size === 0) return;

        const stamped = payload.serverTimestamp ? payload : { ...payload, serverTimestamp: Date.now() };
        recordLocalBroadcast(matchId, stamped);
        const message = JSON.stringify(stamped);

        for (const client of subscribers) {
            if (canReceive(client)) {
                // If this socket is actively replaying missed history for this match,
                // queue live broadcasts so replay messages arrive first without out-of-order drops.
                if (client.replayingMatches && client.replayingMatches.has(matchId)) {
                    client.replayingMatches.get(matchId).push(stamped);
                    continue;
                }
                client.send(message);
            }
        }
    }

    function localBroadcastToAll(payload) {
        const stamped = payload.serverTimestamp ? payload : { ...payload, serverTimestamp: Date.now() };
        if (stamped.matchId) {
            recordLocalBroadcast(Number(stamped.matchId), stamped);
        }
        if (process.env.BENCHMARK_LOOP_STRINGIFY === '1' || process.env.BENCHMARK_LOOP_STRINGIFY === 'true') {
            for (const client of wss.clients) {
                if (client.readyState !== WebSocket.OPEN) continue;
                client.send(JSON.stringify(stamped));
            }
            return;
        }
        const message = JSON.stringify(stamped);
        for (const client of wss.clients) {
            if (canReceive(client)) client.send(message);
        }
    }

    if (activeSub) {
        activeSub.subscribe(GLOBAL_CHANNEL).catch(() => { });
        activeSub.on('message', (channel, raw) => {
            try {
                const parsed = JSON.parse(raw);
                if (channel === GLOBAL_CHANNEL) {
                    if (parsed.type === 'match_created' && parsed.data?.id) {
                        knownMatchIdsSet.add(Number(parsed.data.id));
                    }
                    if (parsed.matchId && wasBroadcastLocally(Number(parsed.matchId), parsed)) {
                        // Already broadcast locally by this instance during degraded mode
                        return;
                    }
                    localBroadcastToAll(parsed);
                } else if (channel.startsWith('sportz:match:')) {
                    const matchId = Number(channel.split(':')[2]);
                    if (matchId) {
                        if (wasBroadcastLocally(matchId, parsed)) {
                            // Already broadcast locally by this instance during degraded mode
                            return;
                        }
                        localBroadcastToMatch(matchId, parsed);
                    }
                }
            } catch { }
        });

        activeSub.on('ready', () => {
            console.log('🔄 [Redis Sub] Redis connection ready/restored. Resubscribing active match channels...');
            activeSub.subscribe(GLOBAL_CHANNEL).catch(() => { });
            for (const matchId of matchSubscribers.keys()) {
                activeSub.subscribe(getMatchChannel(matchId)).catch(() => { });
            }
        });
    }

    if (activePub) {
        activePub.on('ready', () => {
            syncReactionDeltas({
                localReactionDeltas,
                activePub,
                matchReactions,
                onCorrectedTotals: (matchId, corrected) => {
                    localBroadcastToMatch(matchId, {
                        type: 'reaction_snapshot',
                        matchId,
                        counts: { ...corrected },
                    });
                },
            }).catch((err) => console.error('[Reaction Sync] Failed:', err.message));
        });
    }

    const knownMatchIdsSet = knownMatchIds instanceof Set
        ? knownMatchIds
        : Array.isArray(knownMatchIds)
            ? new Set(knownMatchIds)
            : new Set();

    let highestMatchId = null;

    // Match numbers only go up, so this one number answers for all made-up numbers above it.
    function askHighestMatchId() {
        if (!highestMatchId || Date.now() - highestMatchId.askedAt > HIGHEST_MATCH_ID_MS) {
            const answer = (async () => {
                const { db } = await import("../db/db.js");
                const { matches } = await import("../db/schema.js");
                const { max } = await import("drizzle-orm");
                const [row] = await db.select({ highest: max(matches.id) }).from(matches);
                return row?.highest ?? 0;
            })();
            highestMatchId = { askedAt: Date.now(), answer };
            answer.catch(() => { highestMatchId = null; });
        }
        return highestMatchId.answer;
    }

    async function checkMatchExists(matchId) {
        if (knownMatchIds !== null && typeof matchExists !== 'function') {
            return knownMatchIdsSet.has(matchId);
        }
        if (knownMatchIdsSet.has(matchId)) {
            return true;
        }
        if (negativeMatchIdsSet.has(matchId)) {
            return false;
        }

        // Dedupe in-flight lookups: join pending Promise for this matchId
        if (inFlightMatchLookups.has(matchId)) {
            return await inFlightMatchLookups.get(matchId);
        }

        const lookupPromise = (async () => {
            if (typeof matchExists === 'function') {
                const res = await matchExists(matchId);
                if (res) {
                    knownMatchIdsSet.add(matchId);
                } else {
                    negativeMatchIdsSet.add(matchId);
                }
                return res;
            }
            try {
                if (process.env.DATABASE_URL) {
                    if (matchId > await askHighestMatchId()) return false;

                    checkMatchExistsQueryCount++;
                    const { db } = await import("../db/db.js");
                    const { matches } = await import("../db/schema.js");
                    const { eq } = await import("drizzle-orm");
                    const queryStart = Date.now();
                    const [row] = await db
                        .select({ id: matches.id })
                        .from(matches)
                        .where(eq(matches.id, matchId))
                        .limit(1);
                    lastQueryTiming = {
                        queryDurationMs: Date.now() - queryStart,
                        timestamp: Date.now(),
                    };
                    if (row) {
                        knownMatchIdsSet.add(matchId);
                        return true;
                    }
                    negativeMatchIdsSet.add(matchId);
                    return false;
                }
            } catch {
                // DB not reachable or unconfigured (e.g. tests)
            }
            return false;
        })().finally(() => {
            inFlightMatchLookups.delete(matchId);
        });

        inFlightMatchLookups.set(matchId, lookupPromise);
        return await lookupPromise;
    }

    // Gives the reason when the client cannot watch this match, or null when it now does.
    async function addSubscription(socket, matchId, lastSeq) {
        if (!(await checkMatchExists(matchId))) {
            return { code: 'match_not_found', message: `Match ${matchId} not found` };
        }
        if (!socket.subscriptions.has(matchId) && socket.subscriptions.size >= maxSubscriptionsPerSocket) {
            return { message: 'Subscription limit reached' };
        }
        if (socket.readyState !== WebSocket.OPEN) return { message: 'Connection closed' };
        socket.subscriptions.add(matchId);

        // Live events wait in this list until the missed ones are sent.
        if (lastSeq !== null) {
            socket.replayingMatches = socket.replayingMatches || new Map();
            if (!socket.replayingMatches.has(matchId)) {
                socket.replayingMatches.set(matchId, []);
            }
        }

        await subscribe(matchId, socket);
        return null;
    }

    // A reaction can arrive while the match of its subscribe message is still looked up: wait for that.
    async function isWatching(socket, matchId) {
        await socket.newSubscriptions.get(matchId);
        return socket.subscriptions.has(matchId);
    }

    async function subscribe(matchId, socket) {
        let subPromise = null;
        if (!matchSubscribers.has(matchId)) {
            matchSubscribers.set(matchId, new Set());
            if (activeSub) {
                const rawSub = activeSub.subscribe(getMatchChannel(matchId)).catch(() => { });
                if (activeSub.status === 'ready') {
                    subPromise = Promise.race([
                        rawSub,
                        new Promise((resolve) => setTimeout(resolve, 200)),
                    ]);
                }
            }
        }

        matchSubscribers.get(matchId).add(socket);
        if (subPromise) {
            await subPromise;
        }
    }

    function unsubscribe(matchId, socket) {
        const subscribers = matchSubscribers.get(matchId);

        if (!subscribers) return;

        subscribers.delete(socket);

        if (subscribers.size === 0) {
            matchSubscribers.delete(matchId);
            if (activeSub) {
                activeSub.unsubscribe(getMatchChannel(matchId)).catch(() => { });
            }
        }
    }

    function cleanupSubscriptions(socket) {
        if (socket.replayingMatches) {
            socket.replayingMatches.clear();
        }
        if (socket.activeClientReplay) {
            socket.activeClientReplay.cancelled = true;
            if (typeof socket.activeClientReplay.decrementActive === 'function') {
                socket.activeClientReplay.decrementActive();
            }
            socket.activeClientReplay = null;
        }
        for (const matchId of socket.subscriptions) {
            unsubscribe(matchId, socket);
        }
    }

    function broadcastToMatch(matchId, payload) {
        const stamped = payload.serverTimestamp ? payload : { ...payload, serverTimestamp: Date.now() };

        if (activePub && activePub.status === 'ready') {
            publishEvent(getMatchChannel(matchId), stamped, activePub).then((res) => {
                if (!res || !res.success) {
                    console.error(`🚨 [REDIS FAILURE] Failed to publish event for match ${matchId} (${res?.reason || res?.error}). Degrading to local-only broadcast.`);
                    localBroadcastToMatch(matchId, stamped);
                }
            }).catch((err) => {
                console.error(`🚨 [REDIS FAILURE] Publish exception for match ${matchId}: ${err.message}. Degrading to local-only broadcast.`);
                localBroadcastToMatch(matchId, stamped);
            });
            return;
        }

        if (activePub) {
            console.error(`🚨 [REDIS FAILURE] Redis pub client is not ready (status: ${activePub.status}). Degrading to local-only broadcast for match ${matchId}.`);
        }
        localBroadcastToMatch(matchId, stamped);
    }

    async function performReplayGap(socket, matchId, lastSeq) {
        if (lastSeq === null || lastSeq === undefined) return;

        // Initialize replay queue for this socket & match so concurrent live events are held in order
        socket.replayingMatches = socket.replayingMatches || new Map();
        if (!socket.replayingMatches.has(matchId)) {
            socket.replayingMatches.set(matchId, []);
        }

        let replayedEvents = null;
        let isOversizedGap = false;
        let snapshotData = null;

        try {
            // 1. Fetch from Postgres if configured (deduplicated across concurrent requests)
            if (process.env.DATABASE_URL) {
                const replayKey = `${matchId}:${lastSeq}`;
                const cached = recentReplayCache.get(replayKey);
                if (cached && Date.now() - cached.timestamp < 1000) {
                    isOversizedGap = cached.data.isOversizedGap;
                    replayedEvents = cached.data.replayedEvents;
                    snapshotData = cached.data.snapshotData;
                } else {
                    let queryPromise = inFlightReplayQueries.get(replayKey);
                    if (!queryPromise) {
                        queryPromise = (async () => {
                            gapReplayDbQueryCount++;
                            const { db } = await import("../db/db.js");
                            const { commentary, matches } = await import("../db/schema.js");
                            const { eq, gt, asc, desc, and } = await import("drizzle-orm");

                            // Fetch up to 201 events to detect if gap exceeds 200
                            const rows = await db
                                .select()
                                .from(commentary)
                                .where(and(eq(commentary.matchId, matchId), gt(commentary.sequence, lastSeq)))
                                .orderBy(asc(commentary.sequence))
                                .limit(201);

                            if (rows.length > 200) {
                                const [matchRow] = await db
                                    .select()
                                    .from(matches)
                                    .where(eq(matches.id, matchId))
                                    .limit(1);

                                const recent = await db
                                    .select()
                                    .from(commentary)
                                    .where(eq(commentary.matchId, matchId))
                                    .orderBy(desc(commentary.sequence))
                                    .limit(50);

                                return {
                                    isOversizedGap: true,
                                    replayedEvents: null,
                                    snapshotData: {
                                        match: matchRow || null,
                                        recentCommentary: recent.reverse(),
                                    },
                                };
                            } else {
                                return {
                                    isOversizedGap: false,
                                    replayedEvents: rows,
                                    snapshotData: null,
                                };
                            }
                        })().then((result) => {
                            recentReplayCache.set(replayKey, { timestamp: Date.now(), data: result });
                            if (recentReplayCache.size > 200) {
                                const now = Date.now();
                                for (const [k, v] of recentReplayCache.entries()) {
                                    if (now - v.timestamp > 2000) recentReplayCache.delete(k);
                                }
                            }
                            return result;
                        }).finally(() => {
                            inFlightReplayQueries.delete(replayKey);
                        });

                        inFlightReplayQueries.set(replayKey, queryPromise);
                    }

                    try {
                        const res = await queryPromise;
                        isOversizedGap = res.isOversizedGap;
                        replayedEvents = res.replayedEvents;
                        snapshotData = res.snapshotData;
                    } catch (err) {
                        console.warn(`[Replay] DB query skipped/failed for match ${matchId}:`, err.message);
                    }
                }

                if (isOversizedGap && snapshotData) {
                    sendJson(socket, {
                        type: 'snapshot',
                        matchId,
                        reason: 'gap_exceeded',
                        match: snapshotData.match,
                        recentCommentary: snapshotData.recentCommentary,
                    });
                }
            }

            // 2. Fallback to in-memory event buffer (for local/test mode without DB)
            if (!isOversizedGap && replayedEvents === null) {
                const buffer = matchEventBuffer.get(matchId) || [];
                const filtered = buffer.filter((e) => (e.sequence || e.seq) > lastSeq);
                const currentMax = buffer.length > 0 ? (buffer[buffer.length - 1].sequence || buffer[buffer.length - 1].seq) : lastSeq;

                if (currentMax - lastSeq > 200) {
                    sendJson(socket, {
                        type: 'snapshot',
                        matchId,
                        reason: 'gap_exceeded',
                        recentCommentary: buffer.slice(-50),
                    });
                    isOversizedGap = true;
                } else {
                    replayedEvents = filtered;
                }
            }

            // 3. Deliver replayed events in order with no duplicates
            if (!isOversizedGap && Array.isArray(replayedEvents) && replayedEvents.length > 0) {
                sendJson(socket, {
                    type: 'replay_events',
                    matchId,
                    events: replayedEvents,
                    count: replayedEvents.length,
                });

                for (const ev of replayedEvents) {
                    sendJson(socket, {
                        type: 'commentary',
                        data: ev,
                        isReplay: true,
                    });
                }
            }
        } finally {
            // 4. Flush any live events buffered while replay was in flight
            if (socket.replayingMatches && socket.replayingMatches.has(matchId)) {
                const queuedLive = socket.replayingMatches.get(matchId);
                socket.replayingMatches.delete(matchId);
                for (const liveMsg of queuedLive) {
                    sendJson(socket, liveMsg);
                }
            }
        }
    }

    async function handleMessage(socket, data) {
        let message;

        try {
            message = JSON.parse(data.toString());
        } catch {
            sendJson(socket, { type: 'error', message: 'Invalid JSON' });
            return;
        }

        if (message?.type === "subscribe") {
            const matchId = parsePositiveInteger(message?.matchId);
            if (matchId === null) {
                sendJson(socket, { type: 'error', message: 'Invalid matchId' });
                return;
            }

            const lastSeq = typeof message?.lastSeq === 'number' && Number.isInteger(message.lastSeq) && message.lastSeq >= 0
                ? message.lastSeq
                : null;

            const adding = addSubscription(socket, matchId, lastSeq);
            socket.newSubscriptions.set(matchId, adding);
            const refused = await adding.finally(() => socket.newSubscriptions.delete(matchId));
            if (refused) {
                sendJson(socket, { type: 'error', ...refused });
                return;
            }

            sendJson(socket, { type: 'subscribed', matchId });

            let reactionCounts = null;
            if (activePub && activePub.status === 'ready') {
                reactionCounts = await fetchReactionCountsFromRedis(matchId, activePub);
            }
            if (!reactionCounts) {
                reactionCounts = matchReactions.get(matchId) || { '🔥': 0, '👏': 0, '⚡': 0, '❤️': 0, '⚽': 0, '🎯': 0 };
            }

            // Send initial reaction counts (reactions are snapshot-only)
            sendJson(socket, {
                type: 'reaction_snapshot',
                matchId,
                counts: reactionCounts
            });

            // Replay Missed Messages on Reconnect (seq > lastSeq)
            if (lastSeq !== null) {
                await performReplayGap(socket, matchId, lastSeq);
            }

            return;
        }

        if (message?.type === "replay") {
            const matchId = parsePositiveInteger(message?.matchId);
            if (matchId === null) {
                sendJson(socket, { type: 'error', message: 'Invalid matchId' });
                return;
            }

            const lastSeq = typeof message?.lastSeq === 'number' && Number.isInteger(message.lastSeq) && message.lastSeq >= 0
                ? message.lastSeq
                : null;

            if (lastSeq !== null && await isWatching(socket, matchId)) {
                await performReplayGap(socket, matchId, lastSeq);
            }
            return;
        }

        if (message?.type === "client_replay") {
            const matchId = parsePositiveInteger(message?.matchId);
            if (matchId === null) {
                sendJson(socket, { type: 'error', message: 'Invalid matchId' });
                return;
            }

            // Rate-limit replay requests per socket (minimum 3 seconds between requests)
            const now = Date.now();
            if (socket.lastClientReplayAt && now - socket.lastClientReplayAt < 3000) {
                sendJson(socket, {
                    type: 'error',
                    code: 'rate_limited',
                    message: 'Rate limit exceeded: please wait 3 seconds between replay requests',
                });
                return;
            }

            // Cap concurrent client replays per instance
            if (activeClientReplaysCount >= maxConcurrentClientReplays) {
                sendJson(socket, {
                    type: 'error',
                    code: 'replay_concurrency_limit',
                    message: `Server concurrent replay limit reached (${maxConcurrentClientReplays}). Please retry shortly.`,
                });
                return;
            }

            socket.lastClientReplayAt = now;

            // Cancel any in-flight replay on this socket
            if (socket.activeClientReplay) {
                socket.activeClientReplay.cancelled = true;
                if (typeof socket.activeClientReplay.decrementActive === 'function') {
                    socket.activeClientReplay.decrementActive();
                }
                socket.activeClientReplay = null;
            }

            let hasDecremented = false;
            const decrementActive = () => {
                if (!hasDecremented) {
                    hasDecremented = true;
                    activeClientReplaysCount = Math.max(0, activeClientReplaysCount - 1);
                }
            };

            activeClientReplaysCount++;
            const replayState = { cancelled: false, decrementActive };
            socket.activeClientReplay = replayState;

            const speed = message?.speed === '10x' ? '10x' : '1x';
            const intervalMs = speed === '10x' ? 20 : 100;

            try {
                if (!process.env.DATABASE_URL) {
                    sendJson(socket, { type: 'error', message: 'Database not configured for replay' });
                    return;
                }

                if (!(await checkMatchExists(matchId))) {
                    sendJson(socket, { type: 'error', code: 'match_not_found', message: `Match ${matchId} not found` });
                    return;
                }

                const { db } = await import("../db/db.js");
                const { matches, commentary } = await import("../db/schema.js");
                const { eq, asc } = await import("drizzle-orm");

                const [matchRow] = await db
                    .select()
                    .from(matches)
                    .where(eq(matches.id, matchId))
                    .limit(1);

                if (!matchRow) {
                    sendJson(socket, { type: 'error', code: 'match_not_found', message: `Match ${matchId} not found` });
                    return;
                }

                if (matchRow.status !== 'finished') {
                    sendJson(socket, {
                        type: 'error',
                        code: 'match_not_finished',
                        message: `Cannot replay match ${matchId}: only finished matches can be replayed (current status: ${matchRow.status})`,
                    });
                    return;
                }

                const rows = await db
                    .select()
                    .from(commentary)
                    .where(eq(commentary.matchId, matchId))
                    .orderBy(asc(commentary.sequence));

                sendJson(socket, {
                    type: 'client_replay_started',
                    matchId,
                    speed,
                    totalEvents: rows.length,
                });

                // Stream directly to THIS socket alone without touching global DATA_SOURCE
                for (const row of rows) {
                    if (!canReceive(socket) || replayState.cancelled) {
                        break;
                    }
                    sendJson(socket, {
                        type: 'commentary',
                        matchId,
                        data: row,
                        isReplay: true,
                        speed,
                    });
                    if (intervalMs > 0) {
                        await new Promise((r) => setTimeout(r, intervalMs));
                    }
                }

                if (socket.readyState === 1 && !replayState.cancelled) {
                    sendJson(socket, {
                        type: 'client_replay_completed',
                        matchId,
                        totalEvents: rows.length,
                    });
                }
            } catch (err) {
                console.error(`[Client Replay Error] Match ${matchId}:`, err);
                sendJson(socket, {
                    type: 'error',
                    code: 'replay_failed',
                    message: 'The replay did not work. Please try again.',
                });
            } finally {
                replayState.decrementActive();
                if (socket.activeClientReplay === replayState) {
                    socket.activeClientReplay = null;
                }
            }
            return;
        }

        if (message?.type === "reaction") {
            const matchId = parsePositiveInteger(message?.matchId);
            if (matchId === null) {
                sendJson(socket, { type: 'error', message: 'Invalid matchId' });
                return;
            }

            const emoji = message?.emoji;
            if (typeof emoji === 'string' && ALLOWED_EMOJIS.includes(emoji) && await isWatching(socket, matchId)) {
                let counts = null;
                if (activePub && activePub.status === 'ready') {
                    counts = await recordReactionInRedis(matchId, emoji, activePub);
                }
                if (!counts) {
                    if (!matchReactions.has(matchId)) {
                        matchReactions.set(matchId, { '🔥': 0, '👏': 0, '⚡': 0, '❤️': 0, '⚽': 0, '🎯': 0 });
                    }
                    const localCounts = matchReactions.get(matchId);
                    localCounts[emoji] = (localCounts[emoji] || 0) + 1;
                    counts = { ...localCounts };

                    // Accumulate delta for sync back to Redis when connection is restored
                    if (!localReactionDeltas.has(matchId)) {
                        localReactionDeltas.set(matchId, {});
                    }
                    const deltas = localReactionDeltas.get(matchId);
                    deltas[emoji] = (deltas[emoji] || 0) + 1;
                }

                broadcastToMatch(matchId, {
                    type: 'reaction_broadcast',
                    matchId,
                    emoji,
                    counts: { ...counts }
                });
                return;
            }
        }

        if (message?.type === "unsubscribe") {
            const matchId = parsePositiveInteger(message?.matchId);
            if (matchId === null) {
                sendJson(socket, { type: 'error', message: 'Invalid matchId' });
                return;
            }

            unsubscribe(matchId, socket);
            socket.subscriptions.delete(matchId);
            sendJson(socket, { type: 'unsubscribed', matchId });
            return;
        }

        if (message?.type === "ping") {
            sendJson(socket, { type: 'pong' });
        }
    }

    const wss = new WebSocketServer({ noServer: true, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });

    server.on('upgrade', (req, socket, head) => {
        // Node takes its own listeners off this socket. Without one, a connection that breaks
        // now throws an error that ends the whole process.
        socket.on('error', () => socket.destroy());

        acceptUpgrade(req, socket, head).catch((err) => {
            console.error('[WebSocket] Upgrade failed:', err);
            socket.destroy();
        });
    });

    const countUpgrade = createRateLimiter(maxUpgrades);
    const openByAddress = new Map();
    let openConnections = 0;

    // Counts from the start of the upgrade, so that a connection that still waits counts too.
    function takePlace(socket, clientIp, isLocal) {
        const address = addressKey(clientIp);
        const own = openByAddress.get(address) || 0;
        const addressIsFull = own >= maxConnectionsPerAddress && !isLocal;
        if (openConnections >= maxConnections || addressIsFull) return false;

        openConnections++;
        openByAddress.set(address, own + 1);
        socket.once('close', () => {
            openConnections--;
            const left = openByAddress.get(address) - 1;
            if (left > 0) openByAddress.set(address, left);
            else openByAddress.delete(address);
        });
        return true;
    }

    async function acceptUpgrade(req, socket, head) {
        if (req.url.split('?')[0] !== '/ws') {
            refuseUpgrade(socket, '404 Not Found');
            return;
        }

        if (!isAllowedOrigin(req.headers.origin)) {
            refuseUpgrade(socket, '403 Forbidden');
            return;
        }

        const effectiveTrustProxy = trustProxy !== undefined ? trustProxy : isTrustProxyEnabled();
        const clientIp = getClientIp(req, effectiveTrustProxy);
        logDebugIpIfEnabled({
            scope: 'ws',
            req,
            clientIp,
            trustProxy: effectiveTrustProxy,
            debugIp: debugIp !== undefined ? debugIp : isDebugIpEnabled(),
            logger: arcjetLogger,
        });

        const isLocal = isLocalhostIp(clientIp, process.env, arcjetLogger);
        if (!isLocal && countUpgrade(clientIp) > 0) {
            refuseUpgrade(socket, '429 Too Many Requests');
            return;
        }
        if (!takePlace(socket, clientIp, isLocal)) {
            refuseUpgrade(socket, '503 Service Unavailable');
            return;
        }

        if (wsArcjetClient && !isLocal) {
            try {
                const protectOptions = buildProtectOptions(clientIp, arcjetLogger);
                const decision = await wsArcjetClient.protect(req, protectOptions);

                logArcjetDecisionIfNeeded({
                    scope: 'ws',
                    req,
                    clientIp,
                    decision,
                    mode: arcjetMode,
                    logger: arcjetLogger,
                });

                if (decision.isDenied?.()) {
                    refuseUpgrade(socket, decision.reason?.isRateLimit?.() ? '429 Too Many Requests' : '403 Forbidden');
                    return;
                }
            } catch (e) {
                logArcjetError({
                    scope: 'ws',
                    req,
                    clientIp,
                    error: e,
                    mode: arcjetMode,
                    logger: arcjetLogger,
                });
                if (process.env.NODE_ENV === 'production') {
                    refuseUpgrade(socket, '500 Internal Server Error');
                    return;
                }
            }
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req);
        });
    }

    wss.on('connection', (socket) => {
        socket.isAlive = true;
        socket.on('pong', () => { socket.isAlive = true; });

        socket.subscriptions = new Set();
        socket.newSubscriptions = new Map();
        socket.messagesLeft = MESSAGE_BURST;
        socket.lastMessageAt = Date.now();
        socket.ignoredMessages = 0;

        sendJson(socket, { type: 'welcome' });

        // The answer to a ping of the protocol is sent by ws itself, so it only counts here.
        socket.on('ping', () => canReceive(socket) && takeMessage(socket));

        socket.on('message', (data) => {
            if (!canReceive(socket) || !takeMessage(socket)) return;

            handleMessage(socket, data).catch((err) => {
                console.error('[WebSocket] Message failed:', err);
                sendJson(socket, {
                    type: 'error',
                    code: 'server_error',
                    message: 'Something went wrong. Please try again.',
                });
            });
        });

        socket.on('error', () => {
            socket.terminate();
        });

        socket.on('close', () => {
            cleanupSubscriptions(socket);
        });

        socket.on('error', console.error);
    });

    const interval = setInterval(() => {
        wss.clients.forEach((ws) => {
            if (ws.isAlive === false) return ws.terminate();

            ws.isAlive = false;
            ws.ping();
        });
    }, heartbeatMs);

    wss.on('close', () => clearInterval(interval));
    server.on('close', () => {
        clearInterval(interval);
        wss.close();
    });

    const broadcastToAllClients = (arg1, arg2) => {
        const payload = arg2 !== undefined ? arg2 : arg1;
        const stamped = payload.serverTimestamp ? payload : { ...payload, serverTimestamp: Date.now() };

        if (activePub && activePub.status === 'ready') {
            publishEvent(GLOBAL_CHANNEL, stamped, activePub).then((res) => {
                if (!res || !res.success) {
                    console.error(`🚨 [REDIS FAILURE] Failed to publish global event (${res?.reason || res?.error}). Degrading to local-only broadcast.`);
                    localBroadcastToAll(stamped);
                }
            }).catch((err) => {
                console.error(`🚨 [REDIS FAILURE] Global publish exception: ${err.message}. Degrading to local-only broadcast.`);
                localBroadcastToAll(stamped);
            });
            return;
        }

        if (activePub) {
            console.error(`🚨 [REDIS FAILURE] Redis pub client is not ready (status: ${activePub.status}). Degrading to local-only broadcast.`);
        }
        localBroadcastToAll(stamped);
    };

    function broadcastMatchCreated(match) {
        const id = parsePositiveInteger(match?.id);
        if (id !== null) {
            knownMatchIdsSet.add(id);
        }
        broadcastToAllClients({ type: 'match_created', data: match });
    }

    function broadcastCommentary(matchId, comment) {
        const id = Number(matchId);
        let buf = matchEventBuffer.get(id);
        if (!buf) {
            buf = [];
            matchEventBuffer.set(id, buf);
        }
        buf.push(comment);
        if (buf.length > 250) buf.shift();

        broadcastToMatch(id, { type: 'commentary', data: comment });
    }

    function broadcastScoreUpdate(matchId, scoreData) {
        broadcastToAllClients({ type: 'score_update', matchId: Number(matchId), data: scoreData });
    }

    return {
        wss,
        broadcastToAll: broadcastToAllClients,
        broadcastToMatch,
        matchSubscribers,
        knownMatchIds: knownMatchIdsSet,
        checkMatchExists,
        broadcastMatchCreated,
        broadcastCommentary,
        broadcastScoreUpdate,
        getCheckMatchExistsQueryCount,
        resetCheckMatchExistsQueryCount,
        getLastQueryTiming,
    };
}

