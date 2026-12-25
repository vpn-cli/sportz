import { createHash, timingSafeEqual } from 'node:crypto';

// The site has no login. This key is for the owner's own tools: the seeder and the live feed.
// Without ADMIN_API_KEY on the server, nobody has admin rights.
const HEADER = 'x-admin-key';

// Hashes have one length, and timingSafeEqual only compares values of one length.
const sha256 = (value) => createHash('sha256').update(value).digest();

export function hasAdminKey(req) {
    const key = process.env.ADMIN_API_KEY;
    const given = req.headers[HEADER];
    if (!key || typeof given !== 'string') return false;
    return timingSafeEqual(sha256(given), sha256(key));
}

export function refuseWithoutAdminKey(res) {
    return res.status(403).json({ error: 'Admin key required.' });
}

/** Headers for the seeder and the live feed, which write through the API. */
export function adminHeaders() {
    const key = process.env.ADMIN_API_KEY;
    return { 'Content-Type': 'application/json', ...(key ? { [HEADER]: key } : {}) };
}
