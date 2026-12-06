import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'http';

let storedMatch = null;
const updateSets = [];

vi.mock('../src/db/db.js', () => {
  const mockDb = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => (storedMatch ? [{ ...storedMatch }] : [])),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values) => {
        updateSets.push(values);
        if (storedMatch) {
          storedMatch = { ...storedMatch, ...values };
        }
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => (storedMatch ? [{ ...storedMatch }] : [])),
          })),
        };
      }),
    })),
  };

  return {
    db: mockDb,
    withDbRetry: (fn) => fn(),
    handleDbError: (res, err, msg) => res.status(500).json({ error: msg, details: err?.message }),
    warmupDatabase: vi.fn(),
    pool: { options: {} },
  };
});

import { matchRouter } from '../src/routes/matches.js';

describe('PATCH /matches/:id/score live simulation resilience', () => {
  let server;
  let baseUrl;
  let broadcastSpy;

  beforeEach(async () => {
    updateSets.length = 0;
    broadcastSpy = vi.fn();

    const app = express();
    app.use(express.json());
    app.locals.broadcastScoreUpdate = broadcastSpy;
    app.use('/matches', matchRouter);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps a live match with an expired endTime live and broadcasts score updates', async () => {
    storedMatch = {
      id: 265,
      status: 'live',
      startTime: new Date('2026-11-18T16:00:00Z'),
      endTime: new Date('2026-11-18T18:00:00Z'),
      homeScore: 0,
      awayScore: 0,
    };

    const res = await fetch(`${baseUrl}/matches/265/score`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ homeScore: 4, awayScore: 0 }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('live');
    expect(body.data.homeScore).toBe(4);
    expect(broadcastSpy).toHaveBeenCalledWith(265, { homeScore: 4, awayScore: 0 });
  });

  it('promotes a scheduled match to live and updates its score', async () => {
    storedMatch = {
      id: 266,
      status: 'scheduled',
      startTime: new Date('2026-11-18T16:00:00Z'),
      endTime: new Date('2026-11-18T18:00:00Z'),
      homeScore: 0,
      awayScore: 0,
    };

    const res = await fetch(`${baseUrl}/matches/266/score`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ homeScore: 1, awayScore: 0 }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('live');
    expect(body.data.homeScore).toBe(1);
    expect(broadcastSpy).toHaveBeenCalledWith(266, { homeScore: 1, awayScore: 0 });
  });

  it('rejects score updates with 409 when a match is already finished', async () => {
    storedMatch = {
      id: 270,
      status: 'finished',
      startTime: new Date('2026-11-18T16:00:00Z'),
      endTime: new Date('2026-11-18T18:00:00Z'),
      homeScore: 0,
      awayScore: 0,
    };

    const res = await fetch(`${baseUrl}/matches/270/score`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ homeScore: 1, awayScore: 0 }),
    });

    expect(res.status).toBe(409);
    expect(broadcastSpy).not.toHaveBeenCalled();
  });
});
