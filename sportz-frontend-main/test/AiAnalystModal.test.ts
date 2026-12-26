// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAnalystModal } from '../components/AiAnalystModal';
import { fetchAiMatchInsights } from '../services/api';
import { AiInsights, Match } from '../types';

vi.mock('../services/api', () => ({ fetchAiMatchInsights: vi.fn() }));

const match = { id: 7, sport: 'basketball', homeTeam: 'Bears', awayTeam: 'Owls', homeScore: 25, awayScore: 20 } as Match;
const insights = (changes: Partial<AiInsights>): AiInsights => ({
  summary: 'The Bears lead.',
  momentum: { favoredTeam: 'Bears', homeWinProbability: 88, awayWinProbability: 12, description: 'Bears ahead.' },
  keyTacticalPoints: [],
  standoutPlayers: [],
  predictedOutcome: 'Bears win.',
  ...changes,
});

let root: Root;

async function open(answer: Promise<{ data: AiInsights }>) {
  vi.mocked(fetchAiMatchInsights).mockReturnValue(answer);
  await act(async () => root.render(createElement(AiAnalystModal, { isOpen: true, onClose: () => {}, match })));
  return document.body.textContent;
}

describe('AI Analyst window: who wrote the text', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  it('names Gemini when Gemini wrote it', async () => {
    const text = await open(Promise.resolve({ data: insights({ generatedBy: 'gemini-3.8-flash' }) }));
    expect(text).toContain('Gemini 3.8 Flash');
    expect(text).not.toContain('Simple analysis');
  });

  it.each(['deterministic-fallback', undefined])('says that it is a simple analysis for %s', async (generatedBy) => {
    const text = await open(Promise.resolve({ data: insights({ generatedBy }) }));
    expect(text).toContain('Simple analysis, not AI');
    expect(text).toContain('Gemini is not available right now');
    expect(text).not.toContain('Gemini 3.8 Flash');
  });

  it('names nobody while it waits', async () => {
    const text = await open(new Promise(() => {}));
    expect(text).toContain('Synthesizing Match Intelligence');
    expect(text).not.toMatch(/Gemini|Simple analysis/);
  });

  it('shows standout performers only when there are some', async () => {
    expect(await open(Promise.resolve({ data: insights({}) }))).not.toContain('Standout Performers');
    await act(async () => root.unmount());
    root = createRoot(document.body);
    const text = await open(Promise.resolve({ data: insights({ standoutPlayers: ['Ada (Bears)'] }) }));
    expect(text).toContain('Standout Performers');
    expect(text).toContain('Ada (Bears)');
  });
});

describe('AI Analyst window: when Gemini is slow', () => {
  const simple = insights({ summary: 'Simple text.', generatedBy: 'deterministic-fallback' });
  const early = { data: { ...simple, waitingForGemini: true } };
  const late = { data: insights({ summary: 'Text of Gemini.', generatedBy: 'gemini-3.8-flash' }) };
  const ask = vi.mocked(fetchAiMatchInsights);

  const show = (props = {}) => act(async () =>
    root.render(createElement(AiAnalystModal, { isOpen: true, onClose: () => {}, match, ...props })));
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const text = () => document.body.textContent;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    ask.mockReset();
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('shows the simple analysis first, and the text of Gemini when it is there', async () => {
    ask.mockResolvedValueOnce(early).mockResolvedValueOnce(early).mockResolvedValue(late);
    await show();
    expect(text()).toContain('Simple text.');
    expect(text()).toContain('Simple analysis, not AI');
    expect(text()).toContain('Gemini is still writing');
    expect(text()).not.toContain('not available right now');

    await pass(3000);
    expect(text()).toContain('Simple text.');
    await pass(3000);
    expect(text()).toContain('Text of Gemini.');
    expect(text()).toContain('Gemini 3.8 Flash');
    expect(text()).not.toMatch(/Simple|still writing/);

    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('keeps the simple analysis on the page while it asks again', async () => {
    ask.mockResolvedValueOnce(early).mockReturnValue(new Promise(() => {}));
    await show();
    await pass(3000);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(text()).toContain('Simple text.');
    expect(text()).not.toContain('Synthesizing');
  });

  it('says that Gemini is not available when it fails late, and stops asking', async () => {
    ask.mockResolvedValueOnce(early).mockResolvedValue({ data: simple });
    await show();
    await pass(3000);
    expect(text()).toContain('Gemini is not available right now');
    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks again after a short network fault, without an error on the page', async () => {
    ask.mockResolvedValueOnce(early).mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValue(late);
    await show();
    await pass(3000);
    expect(text()).toContain('Simple text.');
    expect(text()).not.toContain('Failed');
    await pass(3000);
    expect(text()).toContain('Text of Gemini.');
  });

  it('stops asking when the window closes', async () => {
    ask.mockResolvedValue(early);
    await show();
    await show({ isOpen: false });
    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('does not show the late answer of another match', async () => {
    let answerFirst: (value: typeof late) => void = () => {};
    ask.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }))
      .mockResolvedValue({ data: insights({ summary: 'Text of match 8.' }) });
    await show();
    await show({ match: { ...match, id: 8 } });
    await act(async () => answerFirst(late));
    expect(text()).toContain('Text of match 8.');
    expect(text()).not.toContain('Text of Gemini.');
  });

  it('Refresh Analysis asks at once, and only one row of questions goes on', async () => {
    ask.mockResolvedValue(early);
    await show();
    const refresh = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Refresh'));
    await act(async () => refresh!.click());
    expect(ask).toHaveBeenCalledTimes(2);
    await pass(3000);
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
