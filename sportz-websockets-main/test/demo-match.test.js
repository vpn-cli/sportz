import { describe, it, expect } from 'vitest';
import { nextDemoEvent, DEMO_TEAMS } from '../src/demo/demo-match.js';

const SPORTS = Object.keys(DEMO_TEAMS);

// Plays a whole match without a database.
function playMatch(sport, id) {
    const [homeTeam, awayTeam] = DEMO_TEAMS[sport];
    const match = { id, sport, homeTeam, awayTeam, homeScore: 0, awayScore: 0 };
    const events = [];
    while (events.at(-1)?.status !== 'finished') {
        if (events.length > 200) throw new Error(`${sport} match ${id} does not end`);
        const event = nextDemoEvent(match, events.length);
        events.push(event);
        Object.assign(match, event.score);
    }
    return { match, events };
}

const manyMatches = (sport) => Array.from({ length: 300 }, (_, i) => playMatch(sport, i + 1));

// The same words, in the same order, as getEventBadge in the web app's LiveFeed.tsx
function badge({ eventType, message }) {
    const text = `${eventType} ${message}`.toLowerCase();
    if (text.includes('goal')) return 'goal';
    if (text.includes('wicket')) return 'wicket';
    if (text.includes('six') || text.includes('maximum')) return 'six';
    if (text.includes('four') || text.includes('boundary')) return 'four';
    if (text.includes('red card')) return 'red card';
    if (text.includes('booked') || text.includes('yellow card')) return 'yellow card';
    if (text.includes('foul')) return 'foul';
    if (text.includes('jumper') || text.includes('dunk') || text.includes('three-pointer')) return 'points';
    return null;
}

const BADGES = {
    goal: 'goal', wicket: 'wicket', six: 'six', four: 'four',
    yellow_card: 'yellow card', foul: 'foul', basket: 'points', three: 'points',
};

describe.each(SPORTS)('A demo %s match', (sport) => {
    const played = manyMatches(sport);

    it('ends by itself after 33 to 70 events', () => {
        for (const { events } of played) {
            expect(events.length).toBeGreaterThanOrEqual(33);
            expect(events.length).toBeLessThanOrEqual(70);
        }
    });

    it('starts without a score, and the last event tells the final score', () => {
        for (const { match, events } of played) {
            expect(events[0].score).toBeUndefined();
            expect(events.at(-1).score).toBeUndefined();
            expect(events.at(-1).message).toContain(
                `${match.homeTeam} ${match.homeScore}, ${match.awayTeam} ${match.awayScore}`
            );
        }
    });

    it('changes one score at a time, for the team in the event, and never goes down', () => {
        for (const { match, events } of played) {
            let [home, away] = [0, 0];
            for (const { score, team } of events.filter((event) => event.score)) {
                const gained = team === match.homeTeam ? score.homeScore - home : score.awayScore - away;
                expect(gained).toBeGreaterThan(0);
                expect(score.homeScore + score.awayScore - home - away).toBe(gained);
                [home, away] = [score.homeScore, score.awayScore];
            }
        }
    });

    it('gives each event the right badge in the web app', () => {
        for (const event of played.flatMap(({ events }) => events)) {
            expect([event.message, badge(event)]).toEqual([event.message, BADGES[event.eventType] ?? null]);
        }
    });

    it('has no badge word in a team name', () => {
        for (const team of DEMO_TEAMS[sport]) {
            expect([team, badge({ eventType: '', message: team })]).toEqual([team, null]);
        }
    });

    it('gives the same event again for the same match, step and score', () => {
        expect(playMatch(sport, 42).events).toEqual(playMatch(sport, 42).events);
        expect(playMatch(sport, 42).events).not.toEqual(playMatch(sport, 43).events);
    });
});

describe('Demo match rules', () => {
    it.each(['football', 'basketball'])('the clock of a %s match never goes back', (sport) => {
        for (const { events } of manyMatches(sport)) {
            const minutes = events.map(({ minute }) => minute);
            expect(minutes).toEqual([...minutes].sort((a, b) => a - b));
        }
    });

    it('a football match has a believable number of goals', () => {
        const goals = manyMatches('football').map(({ match }) => match.homeScore + match.awayScore);
        const average = goals.reduce((sum, count) => sum + count, 0) / goals.length;
        expect(average).toBeGreaterThan(2.5);
        expect(average).toBeLessThan(6);
    });

    it('a basketball match never ends level', () => {
        for (const { match } of manyMatches('basketball')) {
            expect(match.homeScore).not.toBe(match.awayScore);
        }
    });

    it('a cricket chase stops when the target is passed', () => {
        for (const { match, events } of manyMatches('cricket')) {
            const lastBall = events.at(-2);
            if (match.awayScore <= match.homeScore) continue;
            expect(lastBall.score.awayScore).toBe(match.awayScore);
            expect(events.at(-1).message).toContain(`${match.awayTeam} win the chase`);
        }
    });

    it('a cricket team never loses all ten wickets', () => {
        for (const { events } of manyMatches('cricket')) {
            const wickets = events.filter(({ eventType, period }) => eventType === 'wicket' && period === '1st innings');
            expect(wickets.length).toBeLessThan(10);
        }
    });
});
