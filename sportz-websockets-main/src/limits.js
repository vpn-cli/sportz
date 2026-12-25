import net from 'node:net';

// All limits against overuse, with the use of a normal visitor next to each one.
//
// Limits by address: we do not know how many addresses the host adds to X-Forwarded-For.
// If it adds more than one, all visitors look like one address. So each limit by address
// must be high enough for all visitors together.

// A visitor has one connection open. One address can take half of all places, not all of them.
export const MAX_CONNECTIONS = Number(process.env.MAX_WS_CONNECTIONS) || 1000;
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
