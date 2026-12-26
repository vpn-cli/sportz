import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { gemini } = vi.hoisted(() => ({ gemini: { calls: 0, fails: false, takesMs: 0, lastRequest: null } }));

vi.mock('@google/genai', () => ({
    ThinkingLevel: { LOW: 'LOW' },
    GoogleGenAI: class {
        models = {
            generateContent: async (request) => {
                const call = ++gemini.calls;
                gemini.lastRequest = request;
                if (gemini.takesMs) await new Promise((resolve) => setTimeout(resolve, gemini.takesMs));
                if (gemini.fails) throw new Error('quota exceeded');
                return { text: JSON.stringify({ summary: `Answer ${call}` }) };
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

describe('AI analysis: when Gemini is slow', () => {
    const SECOND = 1000;
    let insights;

    // Asks, lets the time go on, and gives the answer, or 'no answer yet'
    async function askAndWait(item, ms) {
        let answer = 'no answer yet';
        insights(item).then((value) => { answer = value; });
        await vi.advanceTimersByTimeAsync(ms);
        return answer;
    }

    beforeEach(async () => {
        Object.assign(gemini, { calls: 0, fails: false, takesMs: 130 * SECOND, lastRequest: null });
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date('2026-12-26T12:00:00Z') });
        vi.stubEnv('GEMINI_API_KEY', 'test-key');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.resetModules();
        const { generateMatchInsights } = await import('../src/services/aiAnalyst.js');
        insights = async (item) => generateMatchInsights(item, []);
    });

    afterEach(() => {
        gemini.takesMs = 0;
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('gives the simple analysis after 4 seconds and says that Gemini is still writing', async () => {
        expect(await askAndWait(match(1), 3.9 * SECOND)).toBe('no answer yet');
        const answer = await askAndWait(match(1), 4 * SECOND);
        expect(answer).toMatchObject({ generatedBy: 'deterministic-fallback', waitingForGemini: true });
        expect(answer.summary).toContain('1 - 0');
    });

    it('waits for an answer that comes in time', async () => {
        gemini.takesMs = 3 * SECOND;
        const answer = await askAndWait(match(1), 3 * SECOND);
        expect(answer.summary).toBe('Answer 1');
        expect(answer).not.toHaveProperty('waitingForGemini');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the late answer for the next request, and asks only once', async () => {
        for (let asked = 0; asked < 12; asked++) await askAndWait(match(1), 10 * SECOND);
        await vi.advanceTimersByTimeAsync(10 * SECOND);
        const answer = await askAndWait(match(1), 0);
        expect(answer).toMatchObject({ summary: 'Answer 1', generatedBy: 'gemini-3.8-flash' });
        expect(answer).not.toHaveProperty('waitingForGemini');
        expect(gemini.calls).toBe(1);
    });

    it('shows the late answer for a live match that changes all the time', async () => {
        const seen = [];
        for (let lastSeq = 1; lastSeq <= 18; lastSeq++) seen.push(await askAndWait(match(1, { lastSeq }), 10 * SECOND));
        expect(gemini.calls).toBe(1);
        expect(seen.at(-1).summary).toBe('Answer 1');

        await vi.advanceTimersByTimeAsync(MINUTE);
        await askAndWait(match(1, { lastSeq: 19 }), 5 * SECOND);
        expect(gemini.calls).toBe(2);
    });

    it('stops saying that Gemini is writing when it fails late, and tries again a minute after that', async () => {
        gemini.fails = true;
        expect((await askAndWait(match(1), 4 * SECOND)).waitingForGemini).toBe(true);
        await vi.advanceTimersByTimeAsync(130 * SECOND);

        const answer = await askAndWait(match(1), 0);
        expect(answer.generatedBy).toBe('deterministic-fallback');
        expect(answer).not.toHaveProperty('waitingForGemini');
        expect(gemini.calls).toBe(1);

        await vi.advanceTimersByTimeAsync(MINUTE);
        await askAndWait(match(1), 4 * SECOND);
        expect(gemini.calls).toBe(2);
    });

    it('asks Gemini to think little, and gives up after three minutes', async () => {
        await askAndWait(match(1), 0);
        expect(gemini.lastRequest.config).toMatchObject({
            thinkingConfig: { thinkingLevel: 'LOW' },
            httpOptions: { timeout: 3 * MINUTE },
        });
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
