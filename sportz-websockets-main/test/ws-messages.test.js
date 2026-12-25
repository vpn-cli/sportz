import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { attachWebSocketServer } from '../src/ws/server.js';

const HIGHEST_MATCH_ID = 40;
const questions = { byNumber: 0, highest: 0 };

// The two questions that a subscribe message can ask: "is there a match n?" and "what is the highest n?"
vi.mock('../src/db/db.js', () => ({
    db: {
        select: () => ({
            from: () => ({
                where: () => ({ limit: async () => { questions.byNumber++; return []; } }),
                then: (resolve) => { questions.highest++; resolve([{ highest: HIGHEST_MATCH_ID }]); },
            }),
        }),
    },
}));

const COUNTS = { '🔥': 0, '👏': 0, '⚡': 0, '❤️': 0, '⚽': 0, '🎯': 0 };

describe('WebSocket messages: what one client can ask for', () => {
    let server;
    let handles;
    const clients = [];

    async function start(options = {}) {
        server = http.createServer();
        handles = attachWebSocketServer(server, { enableRedis: false, knownMatchIds: [1, 2], ...options });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }

    async function connect() {
        const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
        clients.push(client);
        client.messages = [];
        client.on('message', (data) => client.messages.push(JSON.parse(data.toString())));
        client.on('error', () => {});
        await new Promise((resolve) => client.on('open', resolve));
        return client;
    }

    const send = (client, message) => client.send(JSON.stringify(message));
    const received = (client, type) => client.messages.filter((message) => message.type === type);

    // The answer to a ping comes after the answers to everything that was sent before it.
    async function settled(client) {
        const before = received(client, 'pong').length;
        send(client, { type: 'ping' });
        await vi.waitFor(() => expect(received(client, 'pong').length).toBeGreaterThan(before));
        await new Promise((resolve) => setTimeout(resolve, 50));
    }

    async function watch(matchId) {
        const client = await connect();
        send(client, { type: 'subscribe', matchId });
        await vi.waitFor(() => expect(received(client, 'reaction_snapshot')).toHaveLength(1));
        return client;
    }

    beforeEach(() => Object.assign(questions, { byNumber: 0, highest: 0 }));

    afterEach(async () => {
        vi.unstubAllEnvs();
        clients.splice(0).forEach((client) => client.terminate());
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    describe('how much a client can send', () => {
        it('closes the connection on a message that is far longer than any real one', async () => {
            await start();
            const client = await connect();
            const closed = new Promise((resolve) => client.on('close', resolve));
            send(client, { type: 'ping', filler: 'x'.repeat(5000) });
            expect(await closed).toBe(1009);
        });

        it('takes a fast series of clicks', async () => {
            await start();
            const client = await watch(1);
            for (let i = 0; i < 60; i++) send(client, { type: 'reaction', matchId: 1, emoji: '🔥' });
            await vi.waitFor(() => expect(received(client, 'reaction_broadcast')).toHaveLength(60));
        });

        it('ignores messages that come faster than a person can click, then goes on', async () => {
            await start();
            const client = await connect();
            for (let i = 0; i < 500; i++) send(client, { type: 'ping' });
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(received(client, 'pong').length).toBeLessThan(150);

            await settled(client);
            expect(client.readyState).toBe(WebSocket.OPEN);
        });

        it('closes the connection of a client that does not stop', async () => {
            await start();
            const client = await connect();
            for (let i = 0; i < 3000; i++) send(client, { type: 'ping' });
            await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
        });

        it('closes the connection of a client that does not read', async () => {
            await start();
            const reader = await watch(1);
            const silent = await watch(1);
            silent._socket.pause();

            // More than the buffers of the operating system hold.
            for (let i = 0; i < 300; i++) {
                handles.broadcastToMatch(1, { type: 'commentary', data: { matchId: 1, message: 'x'.repeat(100_000) } });
                await new Promise((resolve) => setImmediate(resolve));
            }
            await vi.waitFor(() => expect(handles.wss.clients.size).toBe(1), { timeout: 5000 });
            expect(reader.readyState).toBe(WebSocket.OPEN);
        });
    });

    describe('only for a match that the client watches', () => {
        it('counts a reaction only for a match that the client watches', async () => {
            await start();
            const viewer = await watch(1);
            const stranger = await connect();
            send(stranger, { type: 'reaction', matchId: 1, emoji: '🔥' });
            await settled(stranger);
            expect(received(viewer, 'reaction_broadcast')).toHaveLength(0);

            send(viewer, { type: 'reaction', matchId: 1, emoji: '🔥' });
            await vi.waitFor(() => expect(received(viewer, 'reaction_broadcast')).toHaveLength(1));
            expect(received(viewer, 'reaction_broadcast')[0].counts).toEqual({ ...COUNTS, '🔥': 1 });
        });

        it('counts a reaction that comes while the match is still looked up', async () => {
            const matchExists = () => new Promise((resolve) => setTimeout(() => resolve(true), 100));
            await start({ knownMatchIds: null, matchExists });
            const client = await connect();
            send(client, { type: 'subscribe', matchId: 7 });
            send(client, { type: 'reaction', matchId: 7, emoji: '👏' });
            await vi.waitFor(() => expect(received(client, 'reaction_broadcast')).toHaveLength(1));
        });

        it('replays missed events only for a match that the client watches', async () => {
            vi.stubEnv('DATABASE_URL', '');
            await start();
            for (let sequence = 1; sequence <= 3; sequence++) {
                handles.broadcastCommentary(1, { matchId: 1, sequence, message: `Event ${sequence}` });
            }

            const stranger = await connect();
            send(stranger, { type: 'replay', matchId: 1, lastSeq: 1 });
            await settled(stranger);
            expect(received(stranger, 'replay_events')).toHaveLength(0);

            const viewer = await watch(1);
            send(viewer, { type: 'replay', matchId: 1, lastSeq: 1 });
            await vi.waitFor(() => expect(received(viewer, 'replay_events')).toHaveLength(1));
            expect(received(viewer, 'replay_events')[0].events.map((event) => event.sequence)).toEqual([2, 3]);
        });

        it('forgets a client that leaves while its match is still looked up', async () => {
            let answer;
            const matchExists = () => new Promise((resolve) => { answer = resolve; });
            await start({ knownMatchIds: null, matchExists });
            const client = await connect();
            send(client, { type: 'subscribe', matchId: 7 });
            await vi.waitFor(() => expect(answer).toBeDefined());
            client.terminate();
            await vi.waitFor(() => expect(handles.wss.clients.size).toBe(0));

            answer(true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(handles.matchSubscribers.has(7)).toBe(false);
        });
    });

    describe('match numbers that do not exist', () => {
        it('one database question answers all numbers above the highest match', async () => {
            await start({ knownMatchIds: null });
            const client = await connect();
            for (let i = 1; i <= 50; i++) send(client, { type: 'subscribe', matchId: HIGHEST_MATCH_ID + i });
            send(client, { type: 'subscribe', matchId: 99_999_999_999 });
            await vi.waitFor(() => expect(received(client, 'error')).toHaveLength(51));

            expect(received(client, 'error')[0]).toMatchObject({ code: 'match_not_found' });
            expect(questions).toEqual({ byNumber: 0, highest: 1 });
        });

        it('asks only once for a lower number that has no match', async () => {
            await start({ knownMatchIds: null });
            const client = await connect();
            for (let i = 0; i < 5; i++) {
                send(client, { type: 'subscribe', matchId: 12 });
                await settled(client);
            }
            expect(questions).toEqual({ byNumber: 1, highest: 1 });
        });
    });
});
