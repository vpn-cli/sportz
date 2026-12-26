export interface Match {
  id: string | number;
  sport: string;
  homeTeam: string;
  awayTeam: string;
  status: string; // Allow flexible status strings from API
  startTime: string;
  endTime?: string;
  homeScore: number;
  awayScore: number;
  createdAt?: string;
}

export interface MatchResponse {
  data: Match[];
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface Commentary {
  id: string | number;
  matchId: string | number;
  minute?: number;
  sequence?: number;
  period?: string;
  eventType?: string;
  actor?: string;
  team?: string;
  message: string;
  metadata?: Record<string, unknown>;
  tags?: string[];
  createdAt?: string;
}

export interface CommentaryResponse {
  data: Commentary[];
}

// WebSocket Message Types
export interface WSMessageCommentary {
  type: 'commentary';
  data: Commentary;
  isReplay?: boolean;
  speed?: string;
}

export interface WSMessageScore {
  type: 'score_update';
  matchId: string | number;
  data: {
    homeScore: number;
    awayScore: number;
  };
}

export interface WSMessageWelcome {
  type: 'welcome';
  message?: string;
}

export interface WSMessagePong {
  type: 'pong';
}

export interface WSMessageError {
  type: 'error';
  code: string;
  message: string;
}

export interface WSMessageSubscribed {
  type: 'subscribed';
  matchId: string | number;
}

export interface WSMessageUnsubscribed {
  type: 'unsubscribed';
  matchId: string | number;
}

export interface WSMessageSubscriptions {
  type: 'subscriptions';
  matchIds: Array<string | number>;
}

export interface WSMessageSubscribedAll {
  type: 'subscribed_all';
}

export interface WSMessageUnsubscribedAll {
  type: 'unsubscribed_all';
}

export interface ReactionCounts {
  [emoji: string]: number;
}

export interface WSMessageReactionBroadcast {
  type: 'reaction_broadcast';
  matchId: string | number;
  emoji: string;
  counts: ReactionCounts;
}

export interface WSMessageReactionSnapshot {
  type: 'reaction_snapshot';
  matchId: string | number;
  counts: ReactionCounts;
}

// Sent instead of a replay when the client missed more than 200 events.
export interface WSMessageSnapshot {
  type: 'snapshot';
  matchId: string | number;
  reason: string;
  match?: Match | null;
  recentCommentary: Commentary[]; // oldest first
}

export interface WSMessageClientReplayStarted {
  type: 'client_replay_started';
  matchId: string | number;
  speed: string;
  totalEvents?: number;
  count?: number;
}

export interface WSMessageClientReplayCompleted {
  type: 'client_replay_completed';
  matchId: string | number;
  totalEvents?: number;
  replayedCount?: number;
}

export interface AiInsights {
  summary: string;
  momentum: {
    favoredTeam: string;
    homeWinProbability: number;
    awayWinProbability: number;
    description: string;
  };
  keyTacticalPoints: string[];
  standoutPlayers: string[];
  predictedOutcome: string;
  generatedBy?: string;
  /** This is the simple analysis, and Gemini is still writing: ask again to get its text */
  waitingForGemini?: boolean;
}

export type WSMessage =
  | WSMessageCommentary
  | WSMessageScore
  | WSMessageWelcome
  | WSMessagePong
  | WSMessageError
  | WSMessageSubscribed
  | WSMessageUnsubscribed
  | WSMessageSubscriptions
  | WSMessageSubscribedAll
  | WSMessageUnsubscribedAll
  | WSMessageReactionBroadcast
  | WSMessageReactionSnapshot
  | WSMessageSnapshot
  | WSMessageClientReplayStarted
  | WSMessageClientReplayCompleted;
