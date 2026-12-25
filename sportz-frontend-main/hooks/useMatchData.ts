import { useCallback, useEffect, useRef, useState } from "react";
import { fetchMatchCommentary, fetchMatches } from "../services/api";
import { Commentary, Match, ReactionCounts, WSMessage } from "../types";
import { useWebSocket } from "./useWebSocket";
import { playGoalSound, playImpactSound, playReactionSound } from "../services/soundEffects";

export interface ReplayNotice {
  type: 'limit' | 'rate_limited' | 'info';
  message: string;
}

interface UseMatchData {
  matches: Match[];
  isLoading: boolean;
  error: string | null;
  commentary: Commentary[];
  isCommentaryLoading: boolean;
  wsError: string | null;
  status: ReturnType<typeof useWebSocket>["status"];
  activeMatchId: string | number | null;
  newMatchesCount: number;
  reactions: ReactionCounts;
  recentReaction: { emoji: string; id: number } | null;
  replayNotice: ReplayNotice | null;
  dismissReplayNotice: () => void;
  requestClientReplay: (speed?: '1x' | '10x') => void;
  sendReaction: (emoji: string) => void;
  dismissNewMatches: () => void;
  watchMatch: (id: string | number) => void;
  unwatchMatch: (id: string | number) => void;
  reloadMatches: () => void;
}

export const useMatchData = (): UseMatchData => {
  const [matches, setMatches] = useState<Match[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [commentary, setCommentary] = useState<Commentary[]>([]);
  const [isCommentaryLoading, setIsCommentaryLoading] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  const [activeMatchId, setActiveMatchId] = useState<string | number | null>(null);
  const [newMatchesCount, setNewMatchesCount] = useState(0);
  const [reactions, setReactions] = useState<ReactionCounts>({});
  const [recentReaction, setRecentReaction] = useState<{ emoji: string; id: number } | null>(null);
  const [replayNotice, setReplayNotice] = useState<ReplayNotice | null>(null);
  const latestMatchIdRef = useRef<string | number | null>(null);
  const subscribedMatchIdsRef = useRef(new Set<string>());
  const hasLoadedRef = useRef(false);
  const knownMatchIdsRef = useRef(new Set<string>());
  const newMatchesTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleWSMessage = useCallback((msg: WSMessage) => {
    switch (msg.type) {
      case "score_update":
        playGoalSound();
        setMatches((prevMatches) =>
          prevMatches.map((m) => {
            // Loose equality check for ID (string vs number)
            // eslint-disable-next-line eqeqeq
            if (m.id == msg.matchId) {
              return {
                ...m,
                homeScore: msg.data.homeScore,
                awayScore: msg.data.awayScore,
                status: 'live', // Updating score confirms match is active
              };
            }
            return m;
          })
        );
        break;
      case "commentary": {
        if (
          latestMatchIdRef.current == null ||
          msg.data.matchId != latestMatchIdRef.current
        ) {
          return;
        }
        const eventType = msg.data.eventType?.toLowerCase();
        if (eventType === 'goal' || eventType === 'wicket' || eventType === 'six' || eventType === 'four') {
          playGoalSound();
        } else if (eventType === 'card' || eventType === 'foul') {
          playImpactSound();
        }

        const normalized = {
          ...msg.data,
          createdAt: msg.data.createdAt ?? new Date().toISOString(),
        };
        setCommentary((prev) => {
          if (!msg.isReplay && prev.some((item) => item.id === normalized.id)) {
            return prev;
          }
          return [normalized, ...prev];
        });
        break;
      }
      case "snapshot": {
        const { match, recentCommentary } = msg;
        if (match) {
          setMatches((prevMatches) =>
            // eslint-disable-next-line eqeqeq
            prevMatches.map((m) => (m.id == msg.matchId ? { ...m, ...match } : m))
          );
        }
        // eslint-disable-next-line eqeqeq
        if (latestMatchIdRef.current != null && msg.matchId == latestMatchIdRef.current) {
          const newest = recentCommentary[recentCommentary.length - 1]?.sequence ?? 0;
          setCommentary((prev) => [
            ...prev.filter((item) => (item.sequence ?? 0) > newest),
            ...[...recentCommentary].reverse(),
          ]);
        }
        break;
      }
      case "reaction_snapshot": {
        // eslint-disable-next-line eqeqeq
        if (latestMatchIdRef.current != null && msg.matchId == latestMatchIdRef.current) {
          setReactions(msg.counts || {});
        }
        break;
      }
      case "reaction_broadcast": {
        // eslint-disable-next-line eqeqeq
        if (latestMatchIdRef.current != null && msg.matchId == latestMatchIdRef.current) {
          setReactions(msg.counts || {});
          setRecentReaction({ emoji: msg.emoji, id: Date.now() + Math.random() });
          playReactionSound();
        }
        break;
      }
      case "error":
        if (msg.code === "replay_concurrency_limit") {
          setReplayNotice({
            type: "limit",
            message: "Server replay capacity is currently full. Other fans are watching match replays right now. Please try again in a few moments.",
          });
          setWsError("Server replay capacity full — please retry shortly");
        } else if (msg.code === "rate_limited") {
          setReplayNotice({
            type: "rate_limited",
            message: "Rate limit reached: Please wait 3 seconds before requesting another replay.",
          });
          setWsError("Replay rate limit: please wait 3 seconds");
        } else {
          setWsError(`${msg.code}: ${msg.message}`);
        }
        break;
      case "client_replay_started": {
        const total = msg.totalEvents ?? msg.count ?? 0;
        setCommentary([]);
        setReplayNotice({
          type: "info",
          message: `▶ Replaying match at ${msg.speed || "1x"} speed (${total} events)...`,
        });
        break;
      }
      case "client_replay_completed": {
        const total = msg.totalEvents ?? msg.replayedCount ?? 0;
        setReplayNotice({
          type: "info",
          message: `✅ Match replay finished (${total} events replayed).`,
        });
        break;
      }
      case "subscribed":
      case "unsubscribed":
      case "subscribed_all":
      case "unsubscribed_all":
      case "subscriptions":
      case "welcome":
      case "pong":
        break;
      default:
        break;
    }
  }, []);

  const {
    status,
    connectGlobal,
    subscribeMatch,
    unsubscribeMatch,
    sendReaction: wsSendReaction,
    requestClientReplay: wsRequestClientReplay,
    disconnect,
  } = useWebSocket(handleWSMessage);

  const loadMatches = useCallback(async () => {
    if (!hasLoadedRef.current) {
      setIsLoading(true);
    }
    setError(null);
    try {
      const data = await fetchMatches(100);
      const nextMatches = data.data || [];
      const nextMatchIds = new Set(nextMatches.map((match) => String(match.id)));
      setMatches((prevMatches) => {
        const prevById = new Map<string, Match>(
          prevMatches.map((match) => [String(match.id), match])
        );
        return nextMatches.map((match) => {
          const matchId = String(match.id);
          const prev = prevById.get(matchId);
          if (prev && !subscribedMatchIdsRef.current.has(matchId)) {
            return {
              ...match,
              homeScore: prev.homeScore,
              awayScore: prev.awayScore,
            };
          }
          return match;
        });
      });
      if (knownMatchIdsRef.current.size > 0) {
        let newCount = 0;
        nextMatchIds.forEach((matchId) => {
          if (!knownMatchIdsRef.current.has(matchId)) {
            newCount += 1;
          }
        });
        if (newCount > 0) {
          setNewMatchesCount((prev) => prev + newCount);
          if (newMatchesTimeoutRef.current) {
            clearTimeout(newMatchesTimeoutRef.current);
          }
          newMatchesTimeoutRef.current = setTimeout(() => {
            setNewMatchesCount(0);
            newMatchesTimeoutRef.current = null;
          }, 5000);
        }
      }
      knownMatchIdsRef.current = nextMatchIds;

      nextMatches.forEach((match) => {
        const matchId = String(match.id);
        // Keep the active match panel open if the user is viewing a finished match recap/replay;
        // only clean up background subscriptions for finished matches not currently viewed.
        if (
          subscribedMatchIdsRef.current.has(matchId) &&
          match.status.toLowerCase() === "finished" &&
          latestMatchIdRef.current != match.id
        ) {
          subscribedMatchIdsRef.current.delete(matchId);
          unsubscribeMatch(match.id);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load matches";
      setError(msg);
    } finally {
      if (!hasLoadedRef.current) {
        setIsLoading(false);
        hasLoadedRef.current = true;
      }
    }
  }, [unsubscribeMatch]);

  useEffect(() => {
    loadMatches();
  }, [loadMatches]);

  useEffect(() => {
    const interval = setInterval(() => {
      loadMatches();
    }, 5000);
    return () => clearInterval(interval);
  }, [loadMatches]);

  useEffect(() => {
    connectGlobal();
    return () => {
      disconnect();
    };
  }, [connectGlobal, disconnect]);

  useEffect(() => {
    latestMatchIdRef.current = activeMatchId;
  }, [activeMatchId]);

  useEffect(() => {
    return () => {
      if (newMatchesTimeoutRef.current) {
        clearTimeout(newMatchesTimeoutRef.current);
      }
    };
  }, []);

  const dismissNewMatches = useCallback(() => {
    if (newMatchesTimeoutRef.current) {
      clearTimeout(newMatchesTimeoutRef.current);
      newMatchesTimeoutRef.current = null;
    }
    setNewMatchesCount(0);
  }, []);

  const watchMatch = useCallback(
    (id: string | number) => {
      setCommentary([]);
      setIsCommentaryLoading(true);
      setWsError(null);
      latestMatchIdRef.current = id;
      if (activeMatchId != null && activeMatchId != id) {
        const previousId = String(activeMatchId);
        subscribedMatchIdsRef.current.delete(previousId);
        unsubscribeMatch(activeMatchId);
      }
      setActiveMatchId(id);
      const matchId = String(id);
      subscribedMatchIdsRef.current.add(matchId);
      subscribeMatch(id);
      fetchMatchCommentary(id)
        .then((data) => {
          if (latestMatchIdRef.current == id) {
            setCommentary(data.data || []);
          }
        })
        .catch(() => {
          if (latestMatchIdRef.current == id) {
            setCommentary([]);
          }
        })
        .finally(() => {
          if (latestMatchIdRef.current == id) {
            setIsCommentaryLoading(false);
          }
        });
    },
    [activeMatchId, subscribeMatch, unsubscribeMatch]
  );

  const unwatchMatch = useCallback(
    (id: string | number) => {
      unsubscribeMatch(id);
      const matchId = String(id);
      subscribedMatchIdsRef.current.delete(matchId);
      if (activeMatchId == id) {
        setActiveMatchId(null);
        latestMatchIdRef.current = null;
        setCommentary([]);
        setReactions({});
        setRecentReaction(null);
        setReplayNotice(null);
        setIsCommentaryLoading(false);
      }
    },
    [activeMatchId, unsubscribeMatch]
  );

  const dismissReplayNotice = useCallback(() => {
    setReplayNotice(null);
  }, []);

  const requestClientReplay = useCallback(
    (speed: '1x' | '10x' = '1x') => {
      if (activeMatchId != null) {
        setReplayNotice(null);
        wsRequestClientReplay(activeMatchId, speed);
      }
    },
    [activeMatchId, wsRequestClientReplay]
  );

  const sendReaction = useCallback(
    (emoji: string) => {
      if (activeMatchId != null) {
        wsSendReaction(activeMatchId, emoji);
      }
    },
    [activeMatchId, wsSendReaction]
  );

  return {
    matches,
    isLoading,
    error,
    commentary,
    isCommentaryLoading,
    wsError,
    status,
    activeMatchId,
    newMatchesCount,
    reactions,
    recentReaction,
    replayNotice,
    dismissReplayNotice,
    requestClientReplay,
    sendReaction,
    dismissNewMatches,
    watchMatch,
    unwatchMatch,
    reloadMatches: loadMatches,
  };
};
