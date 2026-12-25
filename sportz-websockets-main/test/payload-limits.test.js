import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCommentarySchema } from '../src/validation/commentary.js';
import { createMatchSchema } from '../src/validation/matches.js';

const seed = JSON.parse(readFileSync(new URL('../src/data/data.json', import.meta.url), 'utf8'));
const times = { startTime: '2026-12-26T10:00:00.000Z', endTime: '2026-12-26T12:00:00.000Z' };
const match = { sport: 'football', homeTeam: 'Neon FC', awayTeam: 'Pixel United', ...times };
const line = { message: 'Kick-off', minute: 1 };

const accepts = (schema, value) => schema.safeParse(value).success;
const refusedField = (schema, value) => schema.safeParse(value).error?.issues[0].path[0];

describe('Longest texts and highest numbers', () => {
    it('takes all matches and lines of the seeder', () => {
        const refused = [
            ...seed.matches.filter((item) => !accepts(createMatchSchema, { ...item, ...times })),
            ...seed.commentary.filter((item) => !accepts(createCommentarySchema, item)),
        ];
        expect(refused).toEqual([]);
    });

    it('takes a full length line with a long team name, as the page sends it', () => {
        const team = 'T'.repeat(100);
        expect(accepts(createCommentarySchema, { ...line, team, actor: `${team} Playmaker` })).toBe(true);
        expect(accepts(createCommentarySchema, { ...line, message: '🏀'.repeat(250) })).toBe(true);
    });

    it.each([
        ['message', 'x'.repeat(501)],
        ['team', 'x'.repeat(101)],
        ['actor', 'x'.repeat(151)],
        ['eventType', 'x'.repeat(51)],
        ['period', 'x'.repeat(51)],
        ['tags', ['x'.repeat(51)]],
        ['tags', Array(21).fill('x')],
        ['provider', 'x'.repeat(201)],
        ['providerEventId', 'x'.repeat(201)],
        ['status', 'x'.repeat(51)],
        ['minute', 1001],
        ['score', { homeScore: 10_000, awayScore: 0 }],
    ])('refuses a line with a too large %s', (field, value) => {
        expect(refusedField(createCommentarySchema, { ...line, [field]: value })).toBe(field);
    });

    it.each([
        ['sport', 'x'.repeat(51)],
        ['homeTeam', 'x'.repeat(101)],
        ['awayTeam', 'x'.repeat(101)],
        ['homeScore', 10_000],
        ['provider', 'x'.repeat(201)],
        ['providerMatchId', 'x'.repeat(201)],
    ])('refuses a match with a too large %s', (field, value) => {
        expect(refusedField(createMatchSchema, { ...match, [field]: value })).toBe(field);
    });
});
