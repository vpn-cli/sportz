import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../src/db/db.js';
import { matches, commentary } from '../src/db/schema.js';
import { matchRouter } from '../src/routes/matches.js';
import { createDemoEvents } from '../src/demo/demo-events.js';

const HOUR = 3600 * 1000;

describe('Demo events', () => {
    let otherIds;

    // Stand-in for the WebSocket server: one visitor, with the given matches open.
    function hubWith(...openMatchIds) {
        return {
            wss: { clients: new Set(['a visitor']) },
            matchSubscribers: new Map(openMatchIds.map((id) => [id, new Set(['a visitor'])])),
            broadcastMatchCreated: vi.fn(),
            broadcastCommentary: vi.fn(),
            broadcastScoreUpdate: vi.fn(),
        };
    }

    const liveDemoMatches = () =>
        db.select().from(matches).where(and(eq(matches.provider, 'demo'), eq(matches.status, 'live')));
    const matchById = async (id) => (await db.select().from(matches).where(eq(matches.id, id)))[0];
    const eventsOf = (id) =>
        db.select().from(commentary).where(eq(commentary.matchId, id)).orderBy(asc(commentary.sequence));

    async function addMatch(values) {
        const [match] = await db.insert(matches).values({
            sport: 'football', homeTeam: 'Home', awayTeam: 'Away', status: 'live', ...values,
        }).returning();
        otherIds.push(match.id);
        return match;
    }

    async function removeDemoMatches() {
        const demo = await db.select({ id: matches.id }).from(matches).where(eq(matches.provider, 'demo'));
        const ids = [...demo.map(({ id }) => id), ...otherIds];
        if (ids.length === 0) return;
        await db.delete(commentary).where(inArray(commentary.matchId, ids));
        await db.delete(matches).where(inArray(matches.id, ids));
    }

    beforeEach(async () => {
        otherIds = [];
        await removeDemoMatches();
    });
    afterEach(removeDemoMatches);

    describe('keeping matches fresh', () => {
        it('makes two live matches for each sport, and no team plays twice', async () => {
            const hub = hubWith();
            await createDemoEvents({ db, hub }).refreshMatches();

            const live = await liveDemoMatches();
            expect(live.map(({ sport }) => sport).sort()).toEqual([
                'basketball', 'basketball', 'cricket', 'cricket', 'football', 'football',
            ]);
            expect(new Set(live.flatMap(({ homeTeam, awayTeam }) => [homeTeam, awayTeam])).size).toBe(12);
            expect(hub.broadcastMatchCreated).toHaveBeenCalledTimes(6);
        });

        it('servers that start together make six matches, not six each', async () => {
            const servers = Array.from({ length: 5 }, () => createDemoEvents({ db, hub: hubWith() }));
            // Open the connections first, so that the servers really work at the same time.
            await Promise.all(servers.map(() => db.execute(sql`select pg_sleep(0.2)`)));
            await Promise.all(servers.map((server) => server.refreshMatches()));

            expect(await liveDemoMatches()).toHaveLength(6);
        });

        it('GET /matches keeps their order while scores change', async () => {
            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();
            const server = express().use('/matches', matchRouter).listen(0, '127.0.0.1');
            await new Promise((resolve) => server.once('listening', resolve));
            const listedIds = async () => {
                const { data } = await (await fetch(`http://127.0.0.1:${server.address().port}/matches?limit=6`)).json();
                return data.map(({ id }) => id);
            };

            const before = await listedIds();
            await db.update(matches).set({ homeScore: 1 }).where(eq(matches.id, before[2]));
            const after = await listedIds();
            await new Promise((resolve) => server.close(resolve));

            expect(before).toHaveLength(6);
            expect(after).toEqual(before);
        });

        it('finishes old matches of the seeder, but no running match and no real match', async () => {
            const past = new Date(Date.now() - HOUR);
            const old = await addMatch({ endTime: past });
            const running = await addMatch({ endTime: new Date(Date.now() + HOUR) });
            const real = await addMatch({ endTime: past, provider: 'football-data.org', providerMatchId: `t${Date.now()}` });

            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();

            expect((await matchById(old.id)).status).toBe('finished');
            expect((await matchById(running.id)).status).toBe('live');
            expect((await matchById(real.id)).status).toBe('live');
        });

        it('finishes an old match without an end time, but not a new one', async () => {
            const old = await addMatch({ createdAt: new Date(Date.now() - 3 * HOUR) });
            const recent = await addMatch({});

            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();

            expect((await matchById(old.id)).status).toBe('finished');
            expect((await matchById(recent.id)).status).toBe('live');
        });
    });

    describe('playing a match', () => {
        it('adds an event only to the demo match that someone has open', async () => {
            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();
            const [open, closed] = await liveDemoMatches();
            const real = await addMatch({ provider: 'football-data.org', providerMatchId: `t${Date.now()}` });

            const hub = hubWith(open.id, real.id);
            await createDemoEvents({ db, hub }).tick();

            const events = await eventsOf(open.id);
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({ sequence: 1, provider: 'demo' });
            expect(hub.broadcastCommentary).toHaveBeenCalledExactlyOnceWith(open.id, events[0]);
            expect(await eventsOf(closed.id)).toEqual([]);
            expect(await eventsOf(real.id)).toEqual([]);
        });

        it('plays a match to the end, stores each score, then a new match takes its place', async () => {
            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();
            const { id } = (await liveDemoMatches()).find(({ sport }) => sport === 'basketball');
            const hub = hubWith(id);
            // Without a pause between events, so that the whole match fits in the test.
            const demo = createDemoEvents({ db, hub, intervalMs: 0 });

            for (let i = 0; i < 70 && (await matchById(id)).status === 'live'; i++) {
                await demo.tick();
                const [lastScore] = hub.broadcastScoreUpdate.mock.calls.at(-1)?.slice(1) ?? [{ homeScore: 0, awayScore: 0 }];
                expect(await matchById(id)).toMatchObject({ homeScore: lastScore.homeScore, awayScore: lastScore.awayScore });
            }

            const match = await matchById(id);
            const events = await eventsOf(id);
            expect(match.status).toBe('finished');
            expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, i) => i + 1));
            expect(events.at(-1).message).toContain(`${match.homeTeam} ${match.homeScore}, ${match.awayTeam} ${match.awayScore}`);

            await demo.tick();
            expect(await eventsOf(id)).toHaveLength(events.length);
            expect((await liveDemoMatches()).filter(({ sport }) => sport === 'basketball')).toHaveLength(2);
        }, 60000);

        it('two servers with the same match open add one event, not two', async () => {
            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();
            const [{ id }] = await liveDemoMatches();
            const servers = [hubWith(id), hubWith(id)].map((hub) => createDemoEvents({ db, hub }));

            await Promise.all(servers.map((server) => server.tick()));
            expect(await eventsOf(id)).toHaveLength(1);

            await servers[1].tick();
            expect(await eventsOf(id)).toHaveLength(1);
        });

        it('a "demo" match of an unknown sport does not stop the others', async () => {
            const strange = await addMatch({ sport: 'chess', provider: 'demo' });
            await createDemoEvents({ db, hub: hubWith() }).refreshMatches();
            const { id } = (await liveDemoMatches()).find(({ sport }) => sport === 'cricket');
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await createDemoEvents({ db, hub: hubWith(strange.id, id) }).tick();

            expect(warn).not.toHaveBeenCalled();
            warn.mockRestore();
            expect(await eventsOf(strange.id)).toEqual([]);
            expect(await eventsOf(id)).toHaveLength(1);
        });
    });

    describe('when nobody is there, or the database fails', () => {
        it('does not use the database while nobody has the site open', async () => {
            const hub = hubWith(1);
            hub.wss.clients.clear();
            const untouchable = new Proxy({}, { get: () => { throw new Error('the database was used'); } });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await createDemoEvents({ db: untouchable, hub }).tick();

            expect(warn).not.toHaveBeenCalled();
            warn.mockRestore();
        });

        it('goes on in the next round after a database error', async () => {
            let broken = true;
            const sometimesBroken = new Proxy(db, {
                get: (target, name) => {
                    if (broken) throw new Error('connection lost');
                    return typeof target[name] === 'function' ? target[name].bind(target) : target[name];
                },
            });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const demo = createDemoEvents({ db: sometimesBroken, hub: hubWith() });

            await demo.tick();
            expect(warn).toHaveBeenCalledWith(expect.any(String), 'connection lost');
            warn.mockRestore();

            broken = false;
            await demo.tick();
            expect(await liveDemoMatches()).toHaveLength(6);
        });
    });
});
