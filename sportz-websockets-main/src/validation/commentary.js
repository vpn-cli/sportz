import { z } from 'zod';
import {
  MAX_ACTOR, MAX_LINE, MAX_MINUTE, MAX_NAME, MAX_SCORE, MAX_SOURCE, MAX_TAGS, MAX_WORD,
} from '../limits.js';

export const listCommentaryQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).optional(),
});

export const createCommentarySchema = z.object({
  // The live feed sends null when the provider gives no minute, actor or team.
  minute: z.number().int().nonnegative().max(MAX_MINUTE).nullable(),
  sequence: z.number().int().optional(),
  period: z.string().max(MAX_WORD).optional(),
  eventType: z.string().max(MAX_WORD).optional(),
  actor: z.string().max(MAX_ACTOR).nullish(),
  team: z.string().max(MAX_NAME).nullish(),
  message: z.string().min(1).max(MAX_LINE),
  score: z.object({
    homeScore: z.number().int().nonnegative().max(MAX_SCORE),
    awayScore: z.number().int().nonnegative().max(MAX_SCORE),
  }).optional(),
  status: z.string().max(MAX_WORD).optional(),
  provider: z.string().max(MAX_SOURCE).optional(),
  providerEventId: z.string().max(MAX_SOURCE).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  tags: z.array(z.string().max(MAX_WORD)).max(MAX_TAGS).optional(),
});
