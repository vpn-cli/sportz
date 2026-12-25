// Which pages can use this server from a browser. A browser always names its page in "Origin".
const LIVE_PAGE = 'https://sportz-rho.vercel.app';
const LOCAL_PAGE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// A * stands for one part of a name, for the preview pages of a host:
// https://sportz-*-my-team.vercel.app
function fits(allowed, origin) {
    const parts = allowed.split('*').map((part) => part.replace(/[^A-Za-z0-9]/g, '\\$&'));
    return new RegExp(`^${parts.join('[a-z0-9-]+')}$`).test(origin);
}

export function isAllowedOrigin(origin) {
    // Scripts, the seeder and health checks send no origin.
    if (!origin || origin === LIVE_PAGE || LOCAL_PAGE.test(origin)) return true;
    return (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((allowed) => allowed.trim())
        .some((allowed) => allowed && fits(allowed, origin));
}
