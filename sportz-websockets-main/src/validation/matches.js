import { z } from 'zod';
import { MAX_NAME, MAX_SCORE, MAX_SOURCE, MAX_WORD } from '../limits.js';

export const MATCH_STATUS = {
  SCHEDULED: 'scheduled',
  LIVE: 'live',
  FINISHED: 'finished',
};

export const listMatchesQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).optional(),
});

export const matchIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export const createMatchSchema = z.object({
  sport: z.string().min(1).max(MAX_WORD),
  homeTeam: z.string().min(1).max(MAX_NAME),
  awayTeam: z.string().min(1).max(MAX_NAME),
  startTime: z.iso.datetime(),
  endTime: z.iso.datetime(),
  homeScore: z.coerce.number().int().nonnegative().max(MAX_SCORE).optional(),
  awayScore: z.coerce.number().int().nonnegative().max(MAX_SCORE).optional(),
  provider: z.string().max(MAX_SOURCE).optional(),
  providerMatchId: z.string().max(MAX_SOURCE).optional(),
}).superRefine((data, ctx) => {
  const start = new Date(data.startTime);
  const end = new Date(data.endTime);
  if (end <= start) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "endTime must be chronologically after startTime",
      path: ["endTime"],
    });
  }
});

export const updateScoreSchema = z.object({
  homeScore: z.coerce.number().int().nonnegative(),
  awayScore: z.coerce.number().int().nonnegative(),
});
