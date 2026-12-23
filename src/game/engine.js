import { Role, RoundPhase, VoteOutcome } from "./types.js";

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function getVotingVoters(room) {
  return room.players.filter((p) => p.isAlive && p.isConnected);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

const POINTS_WIN = 5;

export function recordRoundResultIfGameOver(room) {
  if (room.phase !== RoundPhase.GAME_OVER || !room.winner || room.roundScored) {
    return;
  }

  const currentMap = new Map(
    (Array.isArray(room.leaderboard) ? room.leaderboard : []).map((e) => [
      e.playerId,
      { ...e },
    ]),
  );

  for (const player of room.players) {
    const existing = currentMap.get(player.id) ?? {
      playerId: player.id,
      name: player.name,
      avatarEmoji: player.avatarEmoji ?? null,
      avatarColorValue: player.avatarColorValue ?? null,
      points: 0,
      wins: 0,
      roundsPlayed: 0,
    };

    const won = player.role === room.winner;
    existing.name = player.name;
    existing.avatarEmoji = player.avatarEmoji ?? null;
    existing.avatarColorValue = player.avatarColorValue ?? null;
    existing.roundsPlayed += 1;
    if (won) {
      existing.wins += 1;
      existing.points += POINTS_WIN;
    }
    currentMap.set(player.id, existing);
  }

  room.leaderboard = Array.from(currentMap.values()).sort(
    (a, b) =>
      b.points - a.points || b.wins - a.wins || a.name.localeCompare(b.name),
  );
  room.completedMatches = (Number(room.completedMatches) || 0) + 1;
  room.roundScored = true;
}

function handleTieWithTwoAlive(room) {
  room.consecutiveTieRounds = (room.consecutiveTieRounds ?? 0) + 1;
  if (room.consecutiveTieRounds >= 2) {
    const fallbackWinner = evaluateWinner(room) ?? Role.CIVILIAN;
    room.winner = fallbackWinner;
    room.phase = RoundPhase.GAME_OVER;
    room.phaseEndsAt = null;
    room.pendingMrWhitePlayerId = null;
    clearDiscussionTurns(room);
    room.updatedAt = Date.now();
    return { nextPhase: RoundPhase.GAME_OVER, outcome: VoteOutcome.TIE_SKIP };
  }
  return null;
}

export function normalizeSettings(raw = {}, fallback = {}) {
  const rawPlayerCount = Number(raw.playerCount ?? fallback.playerCount ?? 4);
  const playerCount = clamp(
    Number.isFinite(rawPlayerCount) ? Math.trunc(rawPlayerCount) : 4,
    3,
    12,
  );

  const maxInfiltrators = playerCount - 1;
  const rawUndercover = Number(
    raw.undercoverCount ?? fallback.undercoverCount ?? 1,
  );
  const undercoverCount = clamp(
    Number.isFinite(rawUndercover) ? Math.trunc(rawUndercover) : 1,
    1,
    maxInfiltrators,
  );

  const rawMrWhite = Number(raw.mrWhiteCount ?? fallback.mrWhiteCount ?? 1);
  let mrWhiteCount = clamp(
    Number.isFinite(rawMrWhite) ? Math.trunc(rawMrWhite) : 1,
    0,
    3,
  );
  if (undercoverCount + mrWhiteCount > maxInfiltrators) {
    mrWhiteCount = clamp(maxInfiltrators - undercoverCount, 0, 3);
  }

  const rawCategory =
    typeof raw.category === "string"
      ? raw.category
      : typeof raw.selectedCategory === "string"
        ? raw.selectedCategory
        : fallback.category || fallback.selectedCategory || "Makanan & Minuman";
  const category = rawCategory.trim() || "Makanan & Minuman";

  const useTimer =
    typeof raw.useTimer === "boolean"
      ? raw.useTimer
      : typeof fallback.useTimer === "boolean"
        ? fallback.useTimer
        : true;

  const rawTimerSeconds = Number(
    raw.timerSeconds ?? fallback.timerSeconds ?? 120,
  );
  const timerSeconds = clamp(
    Number.isFinite(rawTimerSeconds) ? Math.trunc(rawTimerSeconds) : 120,
    30,
    600,
  );

  const rawTotalRounds = Number(raw.totalRounds ?? fallback.totalRounds ?? 3);
  const totalRounds = clamp(
    Number.isFinite(rawTotalRounds) ? Math.trunc(rawTotalRounds) : 3,
    1,
    10,
  );

  const rawTurnSeconds = Number(
    raw.turnDurationSeconds ?? fallback.turnDurationSeconds ?? 25,
  );
  const turnDurationSeconds = clamp(
    Number.isFinite(rawTurnSeconds) ? Math.trunc(rawTurnSeconds) : 25,
    10,
    60,
  );

  return {
    playerCount,
    undercoverCount,
    mrWhiteCount,
    category,
    useTimer,
    timerSeconds,
    totalRounds,
    turnDurationSeconds,
  };
}

export function initDiscussionTurns(room) {
  const aliveIds = room.players.filter((p) => p.isAlive).map((p) => p.id);
  const aliveConnectedCount = room.players.filter(
    (p) => p.isAlive && p.isConnected,
  ).length;
  room.turnOrder = aliveIds;
  room.turnIndex = 0;
  room.turnsComplete = false;
  room.turnEndsAt = room.turnsComplete
    ? null
    : Date.now() + (room.config.turnDurationSeconds || 25) * 1000;
}

export function clearDiscussionTurns(room) {
  room.turnOrder = [];
  room.turnIndex = 0;
  room.turnEndsAt = null;
  room.turnsComplete = false;
}

export function syncConfigToPlayerCount(room) {
  const nextCount = clamp(room.players.length, 3, 12);
  room.config.playerCount = nextCount;
  const maxInfiltrators = nextCount - 1;
  room.config.undercoverCount = clamp(
    room.config.undercoverCount ?? 1,
    1,
    maxInfiltrators,
  );
  const maxMrWhite = clamp(nextCount - 2, 0, 3);
  room.config.mrWhiteCount = clamp(
    room.config.mrWhiteCount ?? 0,
    0,
    maxMrWhite,
  );
  if (
    room.config.undercoverCount + room.config.mrWhiteCount >
    maxInfiltrators
  ) {
    room.config.mrWhiteCount = clamp(
      maxInfiltrators - room.config.undercoverCount,
      0,
      maxMrWhite,
    );
  }
}

export function resetRoomToLobby(room) {
  syncConfigToPlayerCount(room);
  room.phase = RoundPhase.LOBBY;
  room.roundNumber = 1;
  room.activeWordPair = null;
  room.phaseAcks = [];
  room.votes = {};
  room.revealedVotes = {};
  room.consecutiveTieRounds = 0;
  room.lastVoteResult = null;
  room.lastEliminatedPlayerId = null;
  room.pendingMrWhitePlayerId = null;
  room.winner = null;
  room.completedMatches = 0;
  room.leaderboard = [];
  room.roundScored = false;
  room.phaseEndsAt = null;
  clearDiscussionTurns(room);
  room.players = room.players.map((p) => ({
    ...p,
    isAlive: true,
    role: null,
    secretWord: null,
  }));
  room.updatedAt = Date.now();
}

export function createDefaultConfig(overrides = {}) {
  return normalizeSettings(overrides);
}

export function startRound(room, wordBank) {
  const cfg = room.config;
  const activePlayers = room.players.filter((p) => p.isConnected);

  if (activePlayers.length < 3) {
    return {
      ok: false,
      error: "Minimal 3 pemain yang terhubung untuk memulai permainan.",
    };
  }

  if (activePlayers.length !== cfg.playerCount) {
    return {
      ok: false,
      error: `Ronde membutuhkan tepat ${cfg.playerCount} pemain yang terhubung.`,
    };
  }

  const pair = wordBank.pickPair(cfg.category, room.usedPairIds);
  if (!pair) {
    return { ok: false, error: "Bank kata kosong." };
  }

  const mrWhiteTotal = clamp(
    cfg.mrWhiteCount,
    0,
    Math.max(0, activePlayers.length - 2),
  );
  const maxUndercover = Math.max(0, activePlayers.length - mrWhiteTotal - 1);
  const undercoverTotal = clamp(cfg.undercoverCount, 1, maxUndercover);

  const roles = [];
  for (let i = 0; i < undercoverTotal; i += 1) roles.push(Role.UNDERCOVER);
  for (let i = 0; i < mrWhiteTotal; i += 1) roles.push(Role.MR_WHITE);
  while (roles.length < activePlayers.length) roles.push(Role.CIVILIAN);

  const assigned = shuffle(roles);
  const roleMap = new Map();
  activePlayers.forEach((p, idx) => {
    const role = assigned[idx];
    const secretWord =
      role === Role.CIVILIAN
        ? pair.civilian
        : role === Role.UNDERCOVER
          ? pair.undercover
          : null;
    roleMap.set(p.id, { role, secretWord });
  });

  room.players = room.players.map((p) => {
    const info = roleMap.get(p.id);
    return {
      ...p,
      role: info ? info.role : null,
      secretWord: info ? info.secretWord : null,
      isAlive: Boolean(info),
    };
  });

  room.roundNumber = 1;
  room.activeWordPair = pair;
  room.usedPairIds = [...room.usedPairIds, pair.id];
  room.phaseAcks = [];
  room.votes = {};
  room.revealedVotes = {};
  room.consecutiveTieRounds = 0;
  room.lastVoteResult = null;
  room.lastEliminatedPlayerId = null;
  room.pendingMrWhitePlayerId = null;
  room.winner = null;
  room.phase = RoundPhase.REVEAL;
  room.roundScored = false;
  room.phaseEndsAt = null;
  clearDiscussionTurns(room);
  room.updatedAt = Date.now();

  return { ok: true };
}

// Matches Flutter's ClassicModeRule.evaluateWinner exactly.
// Jika tersisa tepat 2 pemain (1 Civilian vs 1 Mr. White) tanpa Undercover,
// voting tidak mungkin menghasilkan pemenang karena self-vote dilarang.
// Langsung masuk tebakan terakhir Mr. White agar permainan selalu selesai adil.
function findFinalShowdownMrWhite(room) {
  const alive = room.players.filter((p) => p.isAlive);
  if (alive.length !== 2) return null;
  const aliveCivilians = alive.filter((p) => p.role === Role.CIVILIAN);
  const aliveMrWhites = alive.filter((p) => p.role === Role.MR_WHITE);
  const aliveUndercovers = alive.filter((p) => p.role === Role.UNDERCOVER);
  if (
    aliveCivilians.length === 1 &&
    aliveMrWhites.length === 1 &&
    aliveUndercovers.length === 0
  ) {
    return aliveMrWhites[0];
  }
  return null;
}

export function evaluateWinner(room) {
  const alive = room.players.filter((p) => p.isAlive);
  const aliveCivilians = alive.filter((p) => p.role === Role.CIVILIAN).length;
  const aliveUndercovers = alive.filter(
    (p) => p.role === Role.UNDERCOVER,
  ).length;
  const aliveMrWhites = alive.filter((p) => p.role === Role.MR_WHITE).length;

  if (aliveUndercovers === 0 && aliveMrWhites === 0) {
    return Role.CIVILIAN;
  }
  if (aliveUndercovers >= aliveCivilians && aliveUndercovers > 0) {
    return Role.UNDERCOVER;
  }
  if (aliveCivilians === 0 && aliveMrWhites > 0) {
    return Role.MR_WHITE;
  }
  // Edge case: hanya 1 pemain tersisa di arena (tidak bisa melanjutkan diskusi/voting).
  if (alive.length <= 1) {
    if (aliveUndercovers > 0) return Role.UNDERCOVER;
    if (aliveMrWhites > 0) return Role.MR_WHITE;
    return Role.CIVILIAN;
  }
  return null;
}

export function tallyVotes(room) {
  const alivePlayers = room.players.filter((p) => p.isAlive);
  const aliveIds = new Set(alivePlayers.map((p) => p.id));
  const tally = Object.fromEntries(alivePlayers.map((p) => [p.id, 0]));

  for (const [voterId, targetId] of Object.entries(room.votes)) {
    if (
      voterId !== targetId &&
      aliveIds.has(voterId) &&
      aliveIds.has(targetId)
    ) {
      tally[targetId] = (tally[targetId] ?? 0) + 1;
    }
  }

  const submittedSnapshot = { ...room.votes };
  room.votes = {};
  room.revealedVotes = submittedSnapshot;

  const counts = Object.values(tally);
  const maxVotes = counts.length === 0 ? 0 : Math.max(...counts);

  if (maxVotes === 0) {
    room.lastVoteResult = {
      outcome: VoteOutcome.TIE_SKIP,
      targetPlayerId: null,
      tiedPlayerIds: [],
      tally,
    };

    // 👇 1. Taruh di sini (cabang tidak ada suara)
    if (alivePlayers.length <= 2) {
      const tieOutcome = handleTieWithTwoAlive(room);
      if (tieOutcome) return tieOutcome;
    }

    const showdownMrWhite = findFinalShowdownMrWhite(room);
    if (showdownMrWhite) {
      room.pendingMrWhitePlayerId = showdownMrWhite.id;
      room.phase = RoundPhase.MR_WHITE_GUESS;
      room.phaseEndsAt = null;
      clearDiscussionTurns(room);
      room.updatedAt = Date.now();
      return {
        nextPhase: RoundPhase.MR_WHITE_GUESS,
        outcome: VoteOutcome.TIE_SKIP,
      };
    }

    room.lastEliminatedPlayerId = null;
    room.pendingMrWhitePlayerId = null;
    room.roundNumber += 1;
    room.phase = RoundPhase.DISCUSSION;
    room.phaseAcks = [];
    room.phaseEndsAt = room.config.useTimer
      ? Date.now() + room.config.timerSeconds * 1000
      : null;
    initDiscussionTurns(room);
    room.updatedAt = Date.now();
    return { nextPhase: RoundPhase.DISCUSSION, outcome: VoteOutcome.TIE_SKIP };
  }

  const topIds = Object.entries(tally)
    .filter(([, count]) => count === maxVotes)
    .map(([id]) => id);

  if (topIds.length > 1) {
    room.lastVoteResult = {
      outcome: VoteOutcome.TIE_SKIP,
      targetPlayerId: null,
      tiedPlayerIds: topIds,
      tally,
    };

    // 👇 2. Taruh di sini juga (cabang suara seri)
    if (alivePlayers.length <= 2) {
      const tieOutcome = handleTieWithTwoAlive(room);
      if (tieOutcome) return tieOutcome;
    }

    const showdownMrWhite = findFinalShowdownMrWhite(room);
    if (showdownMrWhite) {
      room.pendingMrWhitePlayerId = showdownMrWhite.id;
      room.phase = RoundPhase.MR_WHITE_GUESS;
      room.phaseEndsAt = null;
      clearDiscussionTurns(room);
      room.updatedAt = Date.now();
      return {
        nextPhase: RoundPhase.MR_WHITE_GUESS,
        outcome: VoteOutcome.TIE_SKIP,
      };
    }

    room.lastEliminatedPlayerId = null;
    room.pendingMrWhitePlayerId = null;
    room.roundNumber += 1;
    room.phase = RoundPhase.DISCUSSION;
    room.phaseAcks = [];
    room.phaseEndsAt = room.config.useTimer
      ? Date.now() + room.config.timerSeconds * 1000
      : null;
    initDiscussionTurns(room);
    room.updatedAt = Date.now();
    return { nextPhase: RoundPhase.DISCUSSION, outcome: VoteOutcome.TIE_SKIP };
  }

  // 👇 3. Reset counter karena ada yang tereliminasi
  room.consecutiveTieRounds = 0;

  const targetId = topIds[0];
  const target = room.players.find((p) => p.id === targetId);
  if (target) {
    target.isAlive = false;
    room.lastEliminatedPlayerId = target.id;
  }

  const requiresMrWhiteGuess = target?.role === Role.MR_WHITE;
  room.pendingMrWhitePlayerId = requiresMrWhiteGuess ? target.id : null;
  room.winner = requiresMrWhiteGuess ? null : evaluateWinner(room);

  room.lastVoteResult = {
    outcome: VoteOutcome.ELIMINATED,
    targetPlayerId: targetId,
    tiedPlayerIds: [],
    tally,
  };
  room.phase = RoundPhase.ELIMINATION_REVEAL;
  room.phaseEndsAt = null;
  clearDiscussionTurns(room);
  room.updatedAt = Date.now();

  return {
    nextPhase: RoundPhase.ELIMINATION_REVEAL,
    outcome: VoteOutcome.ELIMINATED,
    eliminatedPlayer: target ?? null,
    requiresMrWhiteGuess,
    winner: room.winner,
  };
}

export function completeEliminationReveal(room) {
  if (room.phase !== RoundPhase.ELIMINATION_REVEAL) return false;

  if (room.pendingMrWhitePlayerId) {
    room.phase = RoundPhase.MR_WHITE_GUESS;
    room.phaseEndsAt = null;
    room.updatedAt = Date.now();
    return true;
  }

  if (room.winner) {
    room.phase = RoundPhase.GAME_OVER;
    room.phaseEndsAt = null;
    room.updatedAt = Date.now();
    return true;
  }

  const showdownMrWhite = findFinalShowdownMrWhite(room);
  if (showdownMrWhite) {
    room.pendingMrWhitePlayerId = showdownMrWhite.id;
    room.phase = RoundPhase.MR_WHITE_GUESS;
    room.phaseEndsAt = null;
    clearDiscussionTurns(room);
    room.updatedAt = Date.now();
    return true;
  }

  room.roundNumber += 1;
  room.phase = RoundPhase.DISCUSSION;
  room.phaseAcks = [];
  room.phaseEndsAt = room.config.useTimer
    ? Date.now() + room.config.timerSeconds * 1000
    : null;
  initDiscussionTurns(room);
  room.updatedAt = Date.now();
  return true;
}

export function resolveMrWhiteGuess(room, guess) {
  const cleanGuess =
    typeof guess === "string" ? guess.trim().toLowerCase() : "";
  const civilianWord = (room.activeWordPair?.civilian || "")
    .trim()
    .toLowerCase();

  room.pendingMrWhitePlayerId = null;

  if (cleanGuess && civilianWord && cleanGuess === civilianWord) {
    room.winner = Role.MR_WHITE;
    room.phase = RoundPhase.GAME_OVER;
    room.phaseEndsAt = null;
    room.updatedAt = Date.now();
    return { isCorrect: true, winner: Role.MR_WHITE };
  }

  const showdownMrWhite = findFinalShowdownMrWhite(room);
  if (showdownMrWhite) {
    // Jika ini adalah tebakan terakhir di duel 1v1 Civilian vs Mr. White dan tebakan salah,
    // Civilian menang agar tidak terjebak di voting seri selamanya.
    room.winner = Role.CIVILIAN;
    room.phase = RoundPhase.GAME_OVER;
    room.phaseEndsAt = null;
    clearDiscussionTurns(room);
    room.updatedAt = Date.now();
    return { isCorrect: false, winner: Role.CIVILIAN };
  }

  const winner = evaluateWinner(room);
  room.winner = winner;
  if (winner) {
    room.phase = RoundPhase.GAME_OVER;
    room.phaseEndsAt = null;
    clearDiscussionTurns(room);
  } else {
    room.roundNumber += 1;
    room.votes = {};
    room.phaseAcks = [];
    room.phase = RoundPhase.DISCUSSION;
    room.phaseEndsAt = room.config.useTimer
      ? Date.now() + room.config.timerSeconds * 1000
      : null;
    initDiscussionTurns(room);
  }
  room.updatedAt = Date.now();
  return { isCorrect: false, winner };
}

function pointsForPlayer(player, winner) {
  if (!player?.role || player.role !== winner) return 0;
  const base =
    winner === Role.CIVILIAN
      ? 2
      : winner === Role.UNDERCOVER
        ? 4
        : winner === Role.MR_WHITE
          ? 5
          : 0;
  const survivalBonus = player.isAlive ? 1 : 0;
  return base + survivalBonus;
}

export function recordRoundResultIfGameOver(room) {
  if (room.phase !== RoundPhase.GAME_OVER || !room.winner || room.roundScored) {
    return;
  }

  const byKey = new Map(
    (Array.isArray(room.leaderboard) ? room.leaderboard : []).map((entry) => [
      entry.playerKey,
      { ...entry },
    ]),
  );

  for (const player of room.players) {
    const key = player.id;
    const delta = pointsForPlayer(player, room.winner);
    const didWin = player.role === room.winner;
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        playerKey: key,
        playerName: player.name,
        avatarEmoji: player.avatarEmoji ?? null,
        avatarColorValue: player.avatarColorValue ?? null,
        totalScore: delta,
        wins: didWin ? 1 : 0,
        roundsPlayed: 1,
        lastRoundDelta: delta,
      });
    } else {
      byKey.set(key, {
        ...existing,
        playerName: player.name,
        avatarEmoji: player.avatarEmoji ?? existing.avatarEmoji ?? null,
        avatarColorValue:
          player.avatarColorValue ?? existing.avatarColorValue ?? null,
        totalScore: (Number(existing.totalScore) || 0) + delta,
        wins: (Number(existing.wins) || 0) + (didWin ? 1 : 0),
        roundsPlayed: (Number(existing.roundsPlayed) || 0) + 1,
        lastRoundDelta: delta,
      });
    }
  }

  room.leaderboard = Array.from(byKey.values()).sort(
    (a, b) =>
      b.totalScore - a.totalScore ||
      b.wins - a.wins ||
      a.playerName.localeCompare(b.playerName),
  );
  room.completedMatches = (Number(room.completedMatches) || 0) + 1;
  room.roundScored = true;
}
