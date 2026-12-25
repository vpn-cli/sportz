import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { attachWebSocketServer } from '../src/ws/server.js';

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

    afterEach(async () => {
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
});
