// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMatchData } from '../hooks/useMatchData';
import { INITIAL_RECONNECT_DELAY } from '../constants';

const MATCH_ID = 7;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.all.push(this);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  static get current() {
    return FakeWebSocket.all[FakeWebSocket.all.length - 1];
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }
}

const event = (sequence: number, matchId = MATCH_ID) => ({
  id: matchId * 10000 + sequence,
  matchId,
  sequence,
  minute: null,
  message: `Event ${sequence}`,
  createdAt: '2026-12-25T15:00:00.000Z',
});

const events = (from: number, to: number, matchId = MATCH_ID) =>
  Array.from({ length: to - from + 1 }, (_, i) => event(from + i, matchId));

const storedMatch = { id: MATCH_ID, sport: 'football', homeTeam: 'Arsenal', awayTeam: 'Chelsea', status: 'live', homeScore: 0, awayScore: 0 };

describe('useMatchData: snapshot after more than 200 missed events', () => {
  let root: Root;
  let app: ReturnType<typeof useMatchData>;

  const shownSequences = () => app.commentary.map((item) => item.sequence);
  const receive = (message: unknown) => act(async () => FakeWebSocket.current.receive(message));

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const data = url.includes('/commentary') ? events(1, 2).reverse() : [storedMatch];
      return new Response(JSON.stringify({ data }), { status: 200 });
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    FakeWebSocket.all = [];

    root = createRoot(document.createElement('div'));
    const Probe = () => {
      app = useMatchData();
      return null;
    };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => FakeWebSocket.current.open());
    await act(async () => app.watchMatch(MATCH_ID));

    // Event 3 arrives live, then the connection drops and comes back.
    await receive({ type: 'commentary', data: event(3) });
    expect(shownSequences()).toEqual([3, 2, 1]);
    await act(async () => FakeWebSocket.current.drop());
    await act(async () => vi.advanceTimersByTimeAsync(INITIAL_RECONNECT_DELAY));
    await act(async () => FakeWebSocket.current.open());
    expect(FakeWebSocket.current.sent).toEqual([{ type: 'subscribe', matchId: MATCH_ID, lastSeq: 3 }]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // The message that performReplayGap() in src/ws/server.js sends.
  const snapshot = {
    type: 'snapshot',
    matchId: MATCH_ID,
    reason: 'gap_exceeded',
    match: { ...storedMatch, homeScore: 2, awayScore: 1, lastSeq: 300 },
    recentCommentary: events(251, 300),
  };

  it('shows the recent commentary, newest first, and the current score', async () => {
    await receive(snapshot);

    expect(shownSequences()).toEqual(events(251, 300).map((e) => e.sequence).reverse());
    expect(app.matches[0]).toMatchObject({ homeScore: 2, awayScore: 1 });
  });

  it('continues from the snapshot: the next event is no gap, and a repeated one is dropped', async () => {
    await receive(snapshot);
    await receive({ type: 'commentary', data: event(300) });
    await receive({ type: 'commentary', data: event(301) });

    expect(shownSequences().slice(0, 3)).toEqual([301, 300, 299]);
    expect(FakeWebSocket.current.sent.filter((m) => m.type === 'replay')).toEqual([]);
  });

  it('keeps an event that is newer than the snapshot', async () => {
    await receive({ type: 'commentary', data: event(301) });
    await receive(snapshot);

    expect(shownSequences().slice(0, 3)).toEqual([301, 300, 299]);
    expect(shownSequences()).toHaveLength(51);
  });

  it('works without a match row (the server has no database)', async () => {
    const { match, ...withoutMatch } = snapshot;
    await receive(withoutMatch);

    expect(shownSequences()[0]).toBe(300);
    expect(app.matches[0]).toMatchObject({ homeScore: 0, awayScore: 0 });
  });

  it('leaves the open commentary alone when the snapshot is for another match', async () => {
    await receive({ ...snapshot, matchId: 8, match: { ...snapshot.match, id: 8 }, recentCommentary: events(251, 300, 8) });

    expect(shownSequences()).toEqual([3, 2, 1]);
    expect(app.matches[0]).toMatchObject({ homeScore: 0, awayScore: 0 });
  });
});
