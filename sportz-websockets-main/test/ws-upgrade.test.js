import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import net from 'net';
import { WebSocket } from 'ws';
import { attachWebSocketServer } from '../src/ws/server.js';

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('WebSocket upgrade: one bad request harms nobody else', () => {
    let server;
    let port;
    const rawSockets = [];
    const clients = [];

    async function start(options = {}) {
        server = http.createServer();
        const handles = attachWebSocketServer(server, {
            enableRedis: false,
            knownMatchIds: [1],
            wsArcjetClient: null,
            arcjetLogger: quiet,
            ...options,
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
        return handles;
    }

    // Sends an upgrade request with any path, and gives the first line of the answer.
    function upgrade(path) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1');
            rawSockets.push(socket);
            let answer = '';
            const timer = setTimeout(() => reject(new Error(`No answer for ${path}`)), 1500);
            socket.on('data', (chunk) => { answer += chunk; });
            socket.on('error', () => {});
            socket.on('close', () => {
                clearTimeout(timer);
                resolve(answer.split('\r\n')[0]);
            });
            socket.write([
                `GET ${path} HTTP/1.1`,
                'Host: localhost',
                'Connection: Upgrade',
                'Upgrade: websocket',
                'Sec-WebSocket-Version: 13',
                `Sec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}`,
                '\r\n',
            ].join('\r\n'));
        });
    }

    function connect(options) {
        return new Promise((resolve, reject) => {
            const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, options);
            clients.push(client);
            client.messages = [];
            client.on('message', (data) => client.messages.push(JSON.parse(data.toString())));
            client.on('open', () => resolve(client));
            client.on('error', reject);
        });
    }

    afterEach(async () => {
        rawSockets.splice(0).forEach((socket) => socket.destroy());
        clients.splice(0).forEach((client) => client.terminate());
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    it('answers an address that cannot be read, and goes on', async () => {
        await start();
        expect(await upgrade('//')).toBe('HTTP/1.1 404 Not Found');
        expect((await connect()).readyState).toBe(WebSocket.OPEN);
    });

    it('answers another path and closes the connection, instead of leaving it open', async () => {
        await start();
        expect(await upgrade('/other')).toBe('HTTP/1.1 404 Not Found');
    });

    it.each(['/other', '/ws'])('survives a connection that breaks during the upgrade to %s', async (path) => {
        // The answer of the protection service takes a while: the visitor can be gone by then.
        const protect = () => new Promise(() => {});
        await start({ wsArcjetClient: { protect }, trustProxy: true });

        const raw = new Promise((resolve) => server.on('upgrade', (_req, socket) => resolve(socket)));
        const client = net.connect(port, '127.0.0.1');
        rawSockets.push(client);
        client.on('error', () => {});
        client.write(
            `GET ${path} HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: 198.51.100.80\r\n` +
            'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
        );

        // Without a listener, Node throws this error, and that ends the process.
        const socket = await raw;
        expect(() => socket.emit('error', new Error('read ECONNRESET'))).not.toThrow();
    });

    it('tells the visitor when a message fails, instead of ending the process', async () => {
        const matchExists = async () => { throw new Error('database is down: secret-host'); };
        await start({ knownMatchIds: null, matchExists });

        const client = await connect();
        client.send(JSON.stringify({ type: 'subscribe', matchId: 1 }));

        await vi.waitFor(() => {
            expect(client.messages).toContainEqual({
                type: 'error',
                code: 'server_error',
                message: 'Something went wrong. Please try again.',
            });
        });
        expect(client.readyState).toBe(WebSocket.OPEN);
    });

    describe('which pages can connect', () => {
        const page = (origin) => connect({ origin });

        afterEach(() => vi.unstubAllEnvs());

        it.each([
            'https://sportz-rho.vercel.app',
            'http://localhost:3000',
            'http://127.0.0.1:5173',
        ])('accepts %s', async (origin) => {
            await start();
            expect((await page(origin)).readyState).toBe(WebSocket.OPEN);
        });

        it.each([
            'https://example.com',
            'https://sportz-rho.vercel.app.example.com',
            'http://sportz-rho.vercel.app',
            'http://localhost.example.com:3000',
            'null',
        ])('refuses %s', async (origin) => {
            await start();
            await expect(page(origin)).rejects.toThrow('403');
        });

        it('accepts a script, which sends no origin', async () => {
            await start();
            expect((await connect()).readyState).toBe(WebSocket.OPEN);
        });

        it('accepts more pages from ALLOWED_ORIGINS, also the preview pages of one team', async () => {
            vi.stubEnv('ALLOWED_ORIGINS', 'https://sportz.example.org, https://sportz-*-my-team.vercel.app');
            await start();
            await page('https://sportz.example.org');
            await page('https://sportz-git-main-my-team.vercel.app');
            await expect(page('https://sportz-git-main-other-team.vercel.app')).rejects.toThrow('403');
            await expect(page('https://sportz-x.example.com/-my-team.vercel.app')).rejects.toThrow('403');
        });
    });

    describe('highest number of open connections', () => {
        const from = (address) => connect({ headers: { 'x-forwarded-for': address } });

        it('refuses a new connection when the server is full, and takes one again when a place is free', async () => {
            await start({ maxConnections: 2, maxConnectionsPerAddress: 2 });
            const first = await connect();
            await connect();
            await expect(connect()).rejects.toThrow('503');

            first.close();
            await vi.waitFor(() => connect());
        });

        it('one address cannot take all places', async () => {
            await start({ maxConnections: 10, maxConnectionsPerAddress: 2, trustProxy: true });
            await from('198.51.100.90');
            await from('198.51.100.90');
            await expect(from('198.51.100.90')).rejects.toThrow('503');
            await from('198.51.100.91');
        });

        it('counts the many IPv6 addresses of one home as one address', async () => {
            await start({ maxConnections: 10, maxConnectionsPerAddress: 1, trustProxy: true });
            await from('2001:db8:1:2::5');
            await expect(from('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).rejects.toThrow('503');
            await from('2001:db8:1:3::5');
        });

        it('counts a connection that still waits for the protection service', async () => {
            let deny;
            const protect = () => new Promise((resolve) => { deny = () => resolve({ isDenied: () => true }); });
            await start({ maxConnections: 1, wsArcjetClient: { protect }, trustProxy: true });
            const waiting = from('198.51.100.92');
            await vi.waitFor(() => expect(deny).toBeDefined());
            await expect(from('198.51.100.93')).rejects.toThrow('503');

            deny();
            await expect(waiting).rejects.toThrow('403');
        });
    });
});
