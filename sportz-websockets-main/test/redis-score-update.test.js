import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import http from 'http';
import { WebSocket } from 'ws';
import { attachWebSocketServer } from '../src/ws/server.js';

const MATCH_ID = 7;

// In-memory stand-in for one Redis: what the publisher sends reaches the subscriber.
function fakeRedis() {
    const channels = new Set();
    const redisSub = Object.assign(new EventEmitter(), {
        status: 'ready',
        subscribe: async (channel) => { channels.add(channel); },
        unsubscribe: async (channel) => { channels.delete(channel); },
    });
    const redisPub = Object.assign(new EventEmitter(), {
        status: 'ready',
        hgetall: async () => ({}),
        publish: async (channel, message) => {
            if (channels.has(channel)) setImmediate(() => redisSub.emit('message', channel, message));
            return 1;
        },
    });
    return { redisPub, redisSub };
}

describe('Score updates through Redis', () => {
    let server;
    let handles;
    let redis;
    let client;
    let received;

    beforeEach(async () => {
        redis = fakeRedis();
        server = http.createServer();
        handles = attachWebSocketServer(server, { knownMatchIds: [MATCH_ID], ...redis });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        received = [];
        client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
        client.on('message', (raw) => received.push(JSON.parse(raw.toString())));
        await new Promise((resolve) => client.once('open', resolve));
        client.send(JSON.stringify({ type: 'subscribe', matchId: MATCH_ID }));
        await arrived('reaction_snapshot', 1);
    });

    afterEach(async () => {
        client.terminate();
        await new Promise((resolve) => server.close(resolve));
    });

    const ofType = (type) => received.filter((msg) => msg.type === type).map((msg) => msg.data);

    async function arrived(type, count) {
        for (let i = 0; i < 40 && ofType(type).length < count; i++) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    }

    it('a goal reaches the viewer as commentary and as a score', async () => {
        handles.broadcastCommentary(MATCH_ID, { matchId: MATCH_ID, sequence: 12, message: 'GOAL!' });
        handles.broadcastScoreUpdate(MATCH_ID, { homeScore: 1, awayScore: 0, seq: 12 });
        await arrived('score_update', 1);

        expect(ofType('commentary')).toHaveLength(1);
        expect(ofType('score_update')).toEqual([{ homeScore: 1, awayScore: 0, seq: 12 }]);
    });

    it('a corrected score with the same number reaches the viewer', async () => {
        handles.broadcastScoreUpdate(MATCH_ID, { homeScore: 1, awayScore: 0, seq: 12 });
        handles.broadcastScoreUpdate(MATCH_ID, { homeScore: 0, awayScore: 0, seq: 12 });
        await arrived('score_update', 2);

        expect(ofType('score_update').map((score) => score.homeScore)).toEqual([1, 0]);
    });

    it('still drops a message that Redis delivers twice', async () => {
        const goal = JSON.stringify({ type: 'commentary', data: { matchId: MATCH_ID, sequence: 12, message: 'GOAL!' } });
        const score = JSON.stringify({ type: 'score_update', matchId: MATCH_ID, data: { homeScore: 1, awayScore: 0, seq: 12 } });
        for (const [channel, message] of [
            [`sportz:match:${MATCH_ID}`, goal], [`sportz:match:${MATCH_ID}`, goal],
            ['sportz:global', score], ['sportz:global', score],
        ]) {
            await redis.redisPub.publish(channel, message);
        }
        await arrived('score_update', 2);

        expect(ofType('commentary')).toHaveLength(1);
        expect(ofType('score_update')).toHaveLength(1);
    });
});
