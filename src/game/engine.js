import { Role, RoundPhase, VoteOutcome } from "./types.js";

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function createDefaultConfig() {
  return {
    playerCount: 4,
    undercoverCount: 1,
    mrWhiteCount: 0,
    includeMrWhite: false,
    selectedCategory: "Umum",
    useTimer: false,
    timerSeconds: 60,
  };
}

export function startRound(room, wordBank) {
  const cfg = room.config;
  const activePlayers = room.players.filter(
    (p) => p.isConnected || p.isSeatReserved,
  );
  if (activePlayers.length < 4) {
    return { ok: false, error: "Minimal 4 pemain untuk memulai ronde." };
  }

  const pair = wordBank.pickPair(cfg.selectedCategory, room.usedPairIds);
  if (!pair) {
    return { ok: false, error: "Bank kata kosong." };
  }

  const mrWhiteTotal = cfg.includeMrWhite ? cfg.mrWhiteCount : 0;
  const undercoverTotal = Math.min(
    cfg.undercoverCount,
    Math.max(1, activePlayers.length - 2),
  );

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

  room.roundNumber += 1;
  room.activeWordPair = pair;
  room.usedPairIds = [...room.usedPairIds, pair.id];
  room.revealOrder = activePlayers.map((p) => p.id);
  room.revealIndex = 0;
  room.isCurrentRoleRevealed = false;
  room.votes = {};
  room.lastVoteResult = null;
  room.lastEliminatedPlayerId = null;
  room.pendingMrWhitePlayerId = null;
  room.winner = null;
  room.phase = RoundPhase.REVEAL;
  room.phaseEndsAt = null;
  room.updatedAt = Date.now();

  return { ok: true };
}

export function evaluateWinner(room) {
  const alive = room.players.filter((p) => p.isAlive);
  const aliveUndercover = alive.filter(
    (p) => p.role === Role.UNDERCOVER,
  ).length;
  const aliveMrWhite = alive.filter((p) => p.role === Role.MR_WHITE).length;
  const aliveCivilian = alive.filter((p) => p.role === Role.CIVILIAN).length;

  if (aliveUndercover === 0 && aliveMrWhite === 0) return Role.CIVILIAN;
  if (aliveUndercover + aliveMrWhite >= aliveCivilian) return Role.UNDERCOVER;
  return null;
}

export function tallyVotes(room) {
  const tally = {};
  for (const targetId of Object.values(room.votes)) {
    tally[targetId] = (tally[targetId] || 0) + 1;
  }

  let maxVotes = 0;
  let leaders = [];
  for (const [targetId, count] of Object.entries(tally)) {
    if (count > maxVotes) {
      maxVotes = count;
      leaders = [targetId];
    } else if (count === maxVotes) {
      leaders.push(targetId);
    }
  }

  room.votes = {};

  if (leaders.length === 0) {
    room.lastVoteResult = {
      outcome: VoteOutcome.TIE_SKIP,
      targetPlayerId: null,
      tiedPlayerIds: [],
      tally,
    };
    room.phase = RoundPhase.DISCUSSION;
    return;
  }

  if (leaders.length > 1) {
    room.lastVoteResult = {
      outcome: VoteOutcome.TIE_SKIP,
      targetPlayerId: null,
      tiedPlayerIds: leaders,
      tally,
    };
    room.phase = RoundPhase.DISCUSSION;
    return;
  }

  const targetId = leaders[0];
  const target = room.players.find((p) => p.id === targetId);
  if (target) {
    target.isAlive = false;
    room.lastEliminatedPlayerId = target.id;
  }

  room.lastVoteResult = {
    outcome: VoteOutcome.ELIMINATED,
    targetPlayerId: targetId,
    tiedPlayerIds: [],
    tally,
  };

  if (target?.role === Role.MR_WHITE) {
    room.pendingMrWhitePlayerId = target.id;
    room.phase = RoundPhase.MR_WHITE_GUESS;
    return;
  }

  room.phase = RoundPhase.ELIMINATION_REVEAL;
}
