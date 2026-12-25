import { and, count, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { matches, commentary } from '../db/schema.js';
import { ingestEvent } from '../ingestor/ingest-service.js';
import { DEMO_TEAMS, nextDemoEvent } from './demo-match.js';

export const DEMO_PROVIDER = 'demo';
const LIVE_PER_SPORT = 2;
const REFRESH_EVERY_MS = 60_000;
const MATCH_LENGTH_MS = 2 * 3600 * 1000;
const REFRESH_LOCK = 0x5b047; // any number that nothing else locks

// The sport check matters: the public API lets a visitor make a "demo" match of any sport.
const isLiveDemo = and(
    eq(matches.provider, DEMO_PROVIDER),
    eq(matches.status, 'live'),
    inArray(matches.sport, Object.keys(DEMO_TEAMS)),
);

/**
 * Plays invented matches for visitors. Only matches made here (provider "demo") get events.
 * While nobody has the site open, tick() does not use the database.
 *
 * @param hub - what attachWebSocketServer returns
 */
export function createDemoEvents({ db, hub, intervalMs = 6000 }) {
    let refreshedAt = 0;
    let busy = false;

    // Finishes old matches from the seeder, and makes new demo matches for finished ones.
    async function refreshMatches() {
        const now = Date.now();
        const isOver = or(
            lt(matches.endTime, new Date(now)),
            and(isNull(matches.endTime), lt(matches.createdAt, new Date(now - MATCH_LENGTH_MS))),
        );
        await db
            .update(matches)
            .set({ status: 'finished' })
            .where(and(eq(matches.status, 'live'), isNull(matches.provider), isOver));

        const created = await db.transaction(async (tx) => {
            // Two servers on one database: the second one waits, then finds nothing to add.
            await tx.execute(sql`select pg_advisory_xact_lock(${REFRESH_LOCK})`);
            const live = await tx
                .select({ sport: matches.sport, homeTeam: matches.homeTeam, awayTeam: matches.awayTeam })
                .from(matches)
                .where(isLiveDemo);
            const missing = newMatches(live);
            return missing.length > 0 ? tx.insert(matches).values(missing).returning() : [];
        });

        created.forEach(hub.broadcastMatchCreated);
        refreshedAt = Date.now();
    }

    async function playNextEvent(match) {
        // How many demo events the match has, and whether another server added one just now.
        const [{ step, justPlayed }] = await db
            .select({
                step: count(),
                justPlayed: sql`coalesce(max(${commentary.createdAt}) > localtimestamp - make_interval(secs => ${intervalMs * 0.8 / 1000}), false)`,
            })
            .from(commentary)
            .where(and(eq(commentary.matchId, match.id), eq(commentary.provider, DEMO_PROVIDER)));
        if (justPlayed) return;

        const event = nextDemoEvent(match, step);
        await ingestEvent(
            { ...event, matchId: match.id, provider: DEMO_PROVIDER, providerEventId: `${match.id}:${step}` },
            { db, broadcastCommentary: hub.broadcastCommentary, broadcastScoreUpdate: hub.broadcastScoreUpdate },
        );
        if (event.status === 'finished') refreshedAt = 0;
    }

    async function tick() {
        if (busy || hub.wss.clients.size === 0) return;
        busy = true;
        try {
            if (Date.now() - refreshedAt >= REFRESH_EVERY_MS) await refreshMatches();

            const openIds = [...hub.matchSubscribers.keys()];
            if (openIds.length === 0) return;
            const open = await db.select().from(matches).where(and(isLiveDemo, inArray(matches.id, openIds)));
            for (const match of open) await playNextEvent(match);
        } catch (err) {
            console.warn('[Demo Events] Skipped one round:', err.message);
        } finally {
            busy = false;
        }
    }

    function start() {
        refreshMatches().catch((err) => console.warn('[Demo Events] Could not prepare matches:', err.message));
        const timer = setInterval(tick, intervalMs);
        hub.wss.on('close', () => clearInterval(timer));
    }

    return { start, tick, refreshMatches };
}

// The matches to add so that each sport has LIVE_PER_SPORT live ones. A team plays one match at a time.
function newMatches(live) {
    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + MATCH_LENGTH_MS);

    return Object.entries(DEMO_TEAMS).flatMap(([sport, teams]) => {
        const playing = live.filter((match) => match.sport === sport);
        const busyTeams = playing.flatMap(({ homeTeam, awayTeam }) => [homeTeam, awayTeam]);
        const free = teams.filter((team) => !busyTeams.includes(team)).sort(() => Math.random() - 0.5);
        const missing = Math.max(0, LIVE_PER_SPORT - playing.length);

        return Array.from({ length: missing }, (_, i) => ({
            sport,
            homeTeam: free[i * 2],
            awayTeam: free[i * 2 + 1],
            status: 'live',
            provider: DEMO_PROVIDER,
            startTime,
            endTime,
        }));
    });
}
