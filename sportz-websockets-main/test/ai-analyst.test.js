import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { gemini } = vi.hoisted(() => ({ gemini: { calls: 0, fails: false } }));

vi.mock('@google/genai', () => ({
    GoogleGenAI: class {
        models = {
            generateContent: async () => {
                gemini.calls++;
                if (gemini.fails) throw new Error('quota exceeded');
                return { text: JSON.stringify({ summary: `Answer ${gemini.calls}` }) };
            },
        };
    },
}));

const MINUTE = 60_000;
const match = (id, changes = {}) => ({
    id, sport: 'football', homeTeam: 'Neon FC', awayTeam: 'Pixel United',
    homeScore: 1, awayScore: 0, status: 'live', lastSeq: 4, ...changes,
});

describe('AI analysis: how often the server asks Gemini', () => {
    let insights;

    beforeEach(async () => {
        Object.assign(gemini, { calls: 0, fails: false });
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T12:00:00Z') });
        vi.stubEnv('GEMINI_API_KEY', 'test-key');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.resetModules();
        const { generateMatchInsights } = await import('../src/services/aiAnalyst.js');
        insights = async (item) => generateMatchInsights(item, []);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('asks once for a match that has not changed, however many people look', async () => {
        const answers = await Promise.all(Array.from({ length: 20 }, () => insights(match(1))));
        vi.advanceTimersByTime(60 * MINUTE);
        answers.push(await insights(match(1)));

        expect(gemini.calls).toBe(1);
        expect(new Set(answers.map((answer) => answer.summary))).toEqual(new Set(['Answer 1']));
        expect(answers[0].generatedBy).toBe('gemini-3.8-flash');
    });

    it('asks again after a change, but at most once a minute for each match', async () => {
        await insights(match(1));
        expect((await insights(match(1, { lastSeq: 5 }))).summary).toBe('Answer 1');
        expect((await insights(match(2))).summary).toBe('Answer 2');

        vi.advanceTimersByTime(MINUTE);
        expect((await insights(match(1, { homeScore: 2 }))).summary).toBe('Answer 3');
        expect(gemini.calls).toBe(3);
    });

    it('gives the simple analysis when Gemini fails, and tries again after a minute', async () => {
        gemini.fails = true;
        expect((await insights(match(1))).generatedBy).toBe('deterministic-fallback');
        expect((await insights(match(1))).generatedBy).toBe('deterministic-fallback');
        expect(gemini.calls).toBe(1);

        gemini.fails = false;
        vi.advanceTimersByTime(MINUTE);
        expect((await insights(match(1))).summary).toBe('Answer 2');
    });

    it('asks at most 200 times a day, then gives the simple analysis until the next day', async () => {
        for (let id = 1; id <= 205; id++) await insights(match(id));
        expect(gemini.calls).toBe(200);
        expect((await insights(match(300))).generatedBy).toBe('deterministic-fallback');
        expect((await insights(match(200))).summary).toBe('Answer 200');

        vi.advanceTimersByTime(12 * 60 * MINUTE);
        expect((await insights(match(300))).summary).toBe('Answer 201');
    });

    it.each([['0', 0], ['3', 3], ['', 200], ['many', 200]])('MAX_AI_CALLS_PER_DAY=%j means %i', async (value, expected) => {
        vi.stubEnv('MAX_AI_CALLS_PER_DAY', value);
        vi.resetModules();
        expect((await import('../src/limits.js')).MAX_AI_CALLS_PER_DAY).toBe(expected);
    });
});

describe('Simple analysis, without Gemini', () => {
    let generateMatchInsights;
    const lines = [
        { eventType: 'three', team: 'Neon FC', actor: null, message: 'Three-pointer.' },
        { eventType: 'foul', team: 'Pixel United', actor: null, message: 'Foul.' },
    ];

    beforeEach(async () => {
        vi.stubEnv('GEMINI_API_KEY', '');
        ({ generateMatchInsights } = await import('../src/services/aiAnalyst.js'));
    });
    afterEach(() => vi.unstubAllEnvs());

    it.each(['basketball', 'cricket', 'football'])('uses no words of another sport and invents no player: %s', async (sport) => {
        for (const homeScore of [0, 1]) {
            for (const list of [[], lines]) {
                const answer = await generateMatchInsights(match(1, { sport, homeScore }), list);
                expect(JSON.stringify(answer)).not.toMatch(/goal|midfield|playmaker|card/i);
                expect(answer.standoutPlayers).toEqual([]);
                expect(answer.keyTacticalPoints).toHaveLength(3);
            }
        }
    });

    it('names the players of the last events, each once', async () => {
        const answer = await generateMatchInsights(match(1), ['Ada', 'Ada', 'Lin'].map((actor) => ({ ...lines[0], actor })));
        expect(answer.standoutPlayers).toEqual(['Ada (Neon FC)', 'Lin (Neon FC)']);
    });
});
