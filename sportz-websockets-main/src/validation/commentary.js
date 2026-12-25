import { z } from 'zod';

export const listCommentaryQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).optional(),
});

export const createCommentarySchema = z.object({
  // The live feed sends null when the provider gives no minute, actor or team.
  minute: z.number().int().nonnegative().nullable(),
  sequence: z.number().int().optional(),
  period: z.string().optional(),
  eventType: z.string().optional(),
  actor: z.string().nullish(),
  team: z.string().nullish(),
  message: z.string().min(1),
  score: z.object({
    homeScore: z.number().int().nonnegative(),
    awayScore: z.number().int().nonnegative(),
  }).optional(),
  status: z.string().optional(),
  provider: z.string().optional(),
  providerEventId: z.string().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  tags: z.array(z.string()).optional(),
});
