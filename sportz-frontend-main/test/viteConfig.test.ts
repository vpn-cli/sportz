// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest';
import { resolveConfig } from 'vite';
import pkg from 'vite/package.json';

describe('Vite settings', () => {
  const settings = (host = '') => {
    vi.stubEnv('VITE_DEV_HOST', host);
    return resolveConfig({}, 'serve');
  };

  afterEach(() => vi.unstubAllEnvs());

  it('the dev server listens only on this PC, unless VITE_DEV_HOST says otherwise', async () => {
    expect((await settings()).server.host).toBe('127.0.0.1');
    expect((await settings('0.0.0.0')).server.host).toBe('0.0.0.0');
  });

  it('puts no server key into the page', async () => {
    expect(JSON.stringify((await settings()).define ?? {})).not.toMatch(/GEMINI|API_KEY/);
  });

  it('uses Vite 6.4.6 or later', () => {
    const [major, minor, patch] = pkg.version.split('.').map(Number);
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(6_004_006);
  });
});
