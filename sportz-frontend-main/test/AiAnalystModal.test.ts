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
