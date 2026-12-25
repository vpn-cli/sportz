// The script of an invented match: which event comes after `step` earlier events.
// The same match, step and score always give the same event, so two servers that
// play the same match at the same moment do not disagree.

// Invented names only: no real club or player gets a made-up result.
// The web app picks an event's badge by words in its text ("goal", "four", "six",
// "foul", ...), so names and texts use those words only where the badge is right.
export const DEMO_TEAMS = {
    football: ['Harbour City', 'North Bridge', 'Riverside Rovers', 'Old Mill Town', 'Castle Hill', 'Lakeside Rangers'],
    cricket: ['Coral Bay', 'Valley CC', 'Lighthouse XI', 'Hilltop CC', 'Mango Grove', 'Desert Winds'],
    basketball: ['Metro Comets', 'Bay Owls', 'Summit Bears', 'Canal Street', 'Neon Foxes', 'Eastside Giants'],
};

const BALLS_PER_INNINGS = 30;
const QUARTER_MINUTES = 10;

const FOOTBALL_PLAYS = [
    { weight: 10, eventType: 'goal', points: 1, texts: ['{team} score from close range!', '{team} score with a header from the corner!', '{team} score from outside the box!'] },
    { weight: 18, eventType: 'shot', texts: ['{team} shoot just wide of the post.', '{team} hit the crossbar!', 'A long shot from {team} flies over.'] },
    { weight: 12, eventType: 'save', texts: ['The {team} keeper dives and holds a shot from {other}.', 'Strong save! The {team} keeper keeps {other} out.'] },
    { weight: 25, eventType: 'pass', texts: ['{team} keep the ball in midfield.', '{team} build slowly from the back.', 'A quick break by {team} down the left.'] },
    { weight: 13, eventType: 'corner', texts: ['Corner for {team}.', '{team} win a corner on the right.'] },
    { weight: 14, eventType: 'foul', texts: ['Foul by {team} near the centre circle.', 'Foul by {team}. Free kick for {other}.'] },
    { weight: 8, eventType: 'yellow_card', texts: ['Yellow card for a {team} player after a late tackle.'] },
];

const CRICKET_BALLS = [
    { weight: 30, eventType: 'dot', points: 0, texts: ['No run. Good ball from {other}.', 'Defended. No run.'] },
    { weight: 32, eventType: 'run', points: 1, texts: ['One run to {team}.', 'Quick single for {team}.'] },
    { weight: 10, eventType: 'run', points: 2, texts: ['Two runs, well run by {team}.'] },
    { weight: 13, eventType: 'four', points: 4, texts: ['FOUR! {team} find the gap.', 'FOUR! Straight past the bowler.'] },
    { weight: 8, eventType: 'six', points: 6, texts: ['SIX! {team} hit it into the stands.', 'SIX! High over long-on.'] },
    { weight: 7, eventType: 'wicket', points: 0, texts: ['WICKET! {other} break through, clean bowled.', 'WICKET! Caught in the deep by {other}.'] },
];

const BASKETBALL_PLAYS = [
    { weight: 38, eventType: 'basket', points: 2, texts: ['{team} score with a mid-range jumper.', '{team} finish a fast break with a dunk.', '{team} score inside with a dunk.'] },
    { weight: 27, eventType: 'three', points: 3, texts: ['{team} hit a three-pointer from the corner!', 'Three-pointer by {team} from the top!'] },
    { weight: 12, eventType: 'miss', texts: ['{team} miss from outside. Rebound {other}.'] },
    { weight: 11, eventType: 'block', texts: ['Big block! {team} stop {other} at the rim.'] },
    { weight: 12, eventType: 'foul', texts: ['Foul by {team}.'] },
];

const LEVEL_AT_THE_END = { eventType: 'basket', points: 2, texts: ['{team} score with a jumper in the last second!'] };

/**
 * @param match - needs `id`, `sport`, `homeTeam`, `awayTeam`, `homeScore` and `awayScore`
 * @param step - how many events this match already had
 */
export function nextDemoEvent(match, step) {
    return SCRIPTS[match.sport](match, step, randomFor(match.id, step));
}

const SCRIPTS = { football, cricket, basketball };

// One event stands for about two minutes: kick-off, 22 events, half time, 22 events, full time.
function football(match, step, random) {
    const { homeTeam, awayTeam } = match;
    if (step === 0) return { minute: 1, period: '1st half', eventType: 'kickoff', message: `Kick-off: ${homeTeam} against ${awayTeam}.` };
    if (step === 23) return { minute: 45, period: 'Half time', eventType: 'half time', message: `Half time. ${scoreLine(match)}.` };
    if (step === 24) return { minute: 46, period: '2nd half', eventType: 'kickoff', message: 'The second half begins.' };
    if (step >= 47) return { minute: 90, period: 'Full time', eventType: 'full time', message: `Full time. ${scoreLine(match)}.`, status: 'finished' };

    const secondHalf = step > 24;
    const minute = (secondHalf ? 46 + (step - 24) * 2 : step * 2) - (random() < 0.5 ? 1 : 0);
    const side = random() < 0.52 ? 'home' : 'away';
    return { minute, period: secondHalf ? '2nd half' : '1st half', ...play(match, side, pick(FOOTBALL_PLAYS, random), random) };
}

// Five overs a side, one event for each ball. The home team bats first.
function cricket(match, step, random) {
    const { homeTeam, awayTeam, homeScore, awayScore } = match;
    const secondInnings = step > BALLS_PER_INNINGS;
    const batting = secondInnings ? awayTeam : homeTeam;
    const ball = secondInnings ? step - BALLS_PER_INNINGS - 1 : step;
    const period = secondInnings ? '2nd innings' : '1st innings';

    if (step === 0) return { period, eventType: 'start', team: batting, message: `${homeTeam} bat first against ${awayTeam}. Five overs a side.` };
    if (ball === 0) return { period, eventType: 'start', team: batting, message: `${awayTeam} need ${homeScore + 1} runs to win from ${BALLS_PER_INNINGS} balls.` };
    if (secondInnings && (awayScore > homeScore || ball > BALLS_PER_INNINGS)) {
        const result = awayScore > homeScore ? `${awayTeam} win the chase`
            : awayScore < homeScore ? `${homeTeam} win by ${homeScore - awayScore} runs`
            : 'The match is tied';
        return { period: 'Result', eventType: 'result', message: `${result}. ${scoreLine(match)}.`, status: 'finished' };
    }

    const event = play(match, secondInnings ? 'away' : 'home', pick(CRICKET_BALLS, random), random);
    const over = `${Math.floor((ball - 1) / 6)}.${((ball - 1) % 6) + 1}`;
    return { period, ...event, message: `${over}: ${event.message}` };
}

// Four quarters of ten minutes, one event for each minute. A match cannot end level.
function basketball(match, step, random) {
    const { homeTeam, awayTeam, homeScore, awayScore } = match;
    const total = 4 * QUARTER_MINUTES;
    if (step === 0) return { minute: 1, period: 'Q1', eventType: 'tipoff', message: `Tip-off: ${homeTeam} against ${awayTeam}.` };

    const side = random() < 0.52 ? 'home' : 'away';
    if (step > total) {
        if (homeScore === awayScore) return { minute: total, period: 'Q4', ...play(match, side, LEVEL_AT_THE_END, random) };
        return { minute: total, period: 'Final', eventType: 'full time', message: `Final score. ${scoreLine(match)}.`, status: 'finished' };
    }
    return { minute: step, period: `Q${Math.ceil(step / QUARTER_MINUTES)}`, ...play(match, side, pick(BASKETBALL_PLAYS, random), random) };
}

function play(match, side, { eventType, points = 0, texts }, random) {
    const [team, other] = side === 'home' ? [match.homeTeam, match.awayTeam] : [match.awayTeam, match.homeTeam];
    const text = texts[Math.floor(random() * texts.length)];
    const event = { eventType, team, message: text.replaceAll('{team}', team).replaceAll('{other}', other) };
    if (points === 0) return event;

    const score = {
        homeScore: match.homeScore + (side === 'home' ? points : 0),
        awayScore: match.awayScore + (side === 'away' ? points : 0),
    };
    return { ...event, score };
}

function scoreLine({ homeTeam, awayTeam, homeScore, awayScore }) {
    return `${homeTeam} ${homeScore}, ${awayTeam} ${awayScore}`;
}

function pick(plays, random) {
    let rest = random() * plays.reduce((sum, { weight }) => sum + weight, 0);
    return plays.find(({ weight }) => (rest -= weight) < 0) ?? plays[0];
}

// mulberry32: a small random number generator that starts from a seed
function randomFor(matchId, step) {
    let seed = Math.imul(matchId, 0x9e3779b1) ^ Math.imul(step + 1, 0x85ebca6b);
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
