import net from 'node:net';

// All limits against overuse, with the use of a normal visitor next to each one.
//
// Limits by address: we do not know how many addresses the host adds to X-Forwarded-For.
// If it adds more than one, all visitors look like one address. So each limit by address
// must be high enough for all visitors together.

function setting(name, normal) {
    const value = Number(process.env[name]);
    return process.env[name] && value >= 0 ? value : normal;
}

// A visitor has one connection open. One address can take half of all places, not all of them.
export const MAX_CONNECTIONS = setting('MAX_WS_CONNECTIONS', 1000);
export const MAX_CONNECTIONS_PER_ADDRESS = Math.ceil(MAX_CONNECTIONS / 2);

// One home or phone has a whole /64 block of IPv6 addresses, so the block counts as one address.
export function addressKey(ip) {
    if (!net.isIPv6(ip || '')) return String(ip);
    const [left, right = ''] = ip.split('::');
    const start = left.split(':').filter(Boolean);
    const end = right.split(':').filter(Boolean);
    const zeros = Array(Math.max(0, 8 - start.length - end.length)).fill('0');
    return [...start, ...zeros, ...end].slice(0, 4).join(':');
}

// The longest message of the page has about 60 characters.
export const MAX_MESSAGE_BYTES = 4 * 1024;

// The page sends one or two messages for each click. Fast clicking is about 8 clicks a second.
export const MESSAGE_BURST = 100;
export const MESSAGES_PER_SECOND = 10;
// More messages than allowed are ignored. After this many, the connection is closed.
export const MAX_IGNORED_MESSAGES = 1000;

// How long the highest match number is kept, before the next made-up number asks for it again.
export const HIGHEST_MATCH_ID_MS = 2000;

// A phone that comes back gets at most 200 missed events, about 0.4 MB.
export const MAX_WAITING_BYTES = 1024 * 1024;

// Real team names have up to 25 characters, and real lines up to 100. The Auto-Sim of the page adds
// a word to a team name for the actor. The input field of the page also stops at MAX_LINE.
export const MAX_LINE = 500;
export const MAX_NAME = 100;
export const MAX_ACTOR = MAX_NAME + 50;
export const MAX_WORD = 50;
export const MAX_SOURCE = 200;
export const MAX_TAGS = 20;
export const MAX_MINUTE = 1000;

// The Auto-Sim needs hours for this.
export const MAX_SCORE = 9999;

// A full length line with all other fields has about 4 kB.
export const MAX_BODY = '16kb';

// For each address in ten seconds. An open page sends 2 requests, a running Auto-Sim 4 changes, and
// a page opens one WebSocket. These work without Arcjet, which lets all through when it has a fault.
const WINDOW_MS = 10_000;
export const MAX_REQUESTS = 600;
export const MAX_WRITES = 100;
export const MAX_UPGRADES = 300;

/** Counts calls for each address. Gives how many calls over the limit there are: 0 is fine. */
export function createRateLimiter(max) {
    let counts = new Map();
    let endsAt = 0;
    return (ip) => {
        const now = Date.now();
        if (now >= endsAt) {
            counts = new Map();
            endsAt = now + WINDOW_MS;
        }
        const address = addressKey(ip);
        const count = (counts.get(address) || 0) + 1;
        counts.set(address, count);
        return Math.max(0, count - max);
    };
}

// Gemini costs money. A match keeps its answer until it changes. For a match that changes all the
// time, a new question goes out a minute after the last answer. Without Gemini, the page shows a simple analysis.
export const AI_PAUSE_MS = 60_000;
// Gemini often needs one or two minutes. A visitor waits this long, then gets the simple analysis first.
export const AI_WAIT_MS = 4_000;
// The slowest answer seen took 129 seconds.
export const AI_TIMEOUT_MS = 180_000;
export const MAX_AI_CALLS_PER_DAY = setting('MAX_AI_CALLS_PER_DAY', 200);
export const MAX_KEPT_AI_ANSWERS = 500;
