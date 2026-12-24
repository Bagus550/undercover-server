import crypto from "node:crypto";
import { RoundPhase } from "./types.js";
import { createDefaultConfig } from "./engine.js";

function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function sanitizeAvatarColor(value) {
  return Number.isInteger(value) ? value : null;
}

function sanitizeEmoji(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 16) : null;
}

export class RoomManager {
  constructor({ ttlMs, hostMigrationMs, eliminationRevealMs = 3_500 }) {
    this.ttlMs = ttlMs;
    this.hostMigrationMs = hostMigrationMs;
    this.eliminationRevealMs = eliminationRevealMs;
    this.rooms = new Map();
    this.cleanupTimer = null;
    this.hostTimers = new Map();
    this.phaseTimers = new Map();
    this.turnTimers = new Map();
  }

  bumpVersion(room) {
    room.version += 1;
    room.updatedAt = Date.now();
    return room.version;
  }

  createRoom({
    hostName,
    avatarEmoji = null,
    avatarColorValue = null,
    socketId,
    config = {},
  }) {
    let code = makeRoomCode();
    while (this.rooms.has(code)) code = makeRoomCode();

    const hostId = crypto.randomUUID();
    const reconnectToken = crypto.randomUUID();
    const now = Date.now();

    const room = {
      code,
      hostId,
      phase: RoundPhase.LOBBY,
      roundNumber: 1,
      version: 1,
      config: createDefaultConfig(config),
      players: [
        {
          id: hostId,
          reconnectToken,
          name: (hostName || "Host").trim().slice(0, 24),
          avatarEmoji: sanitizeEmoji(avatarEmoji),
          avatarColorValue: sanitizeAvatarColor(avatarColorValue),
          socketId,
          isConnected: true,
          isAlive: true,
          role: null,
          secretWord: null,
        },
      ],
      activeWordPair: null,
      usedPairIds: [],
      phaseAcks: [],
      votes: {},
      revealedVotes: {},
      lastVoteResult: null,
      lastEliminatedPlayerId: null,
      pendingMrWhitePlayerId: null,
      winner: null,
      completedMatches: 0,
      leaderboard: [],
      phaseEndsAt: null,
      turnOrder: [],

      turnIndex: 0,
      turnEndsAt: null,
      turnsComplete: false,
      createdAt: now,
      updatedAt: now,
    };

    this.rooms.set(code, room);
    return { room, playerId: hostId, reconnectToken };
  }

  getRoom(code) {
    return (
      this.rooms.get(
        String(code || "")
          .trim()
          .toUpperCase(),
      ) || null
    );
  }

  joinRoom(
    code,
    { name, avatarEmoji = null, avatarColorValue = null, socketId },
  ) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: "Room tidak ditemukan." };

    if (room.phase !== RoundPhase.LOBBY) {
      return { ok: false, error: "Room sudah memulai permainan." };
    }
    if (room.players.length >= room.config.playerCount) {
      return { ok: false, error: "Room sudah penuh." };
    }

    const cleanName = (name || "Player").trim().slice(0, 24);
    const duplicate = room.players.some(
      (p) => p.name.trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (duplicate) {
      return {
        ok: false,
        error: `Nama "${cleanName}" sudah dipakai pemain di room ini.`,
      };
    }

    const playerId = crypto.randomUUID();
    const reconnectToken = crypto.randomUUID();
    room.players.push({
      id: playerId,
      reconnectToken,
      name: cleanName,
      avatarEmoji: sanitizeEmoji(avatarEmoji),
      avatarColorValue: sanitizeAvatarColor(avatarColorValue),
      socketId,
      isConnected: true,
      isAlive: true,
      role: null,
      secretWord: null,
    });
    this.bumpVersion(room);

    return { ok: true, room, playerId, reconnectToken };
  }

  reconnectPlayer(code, { playerId, reconnectToken, socketId }) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: "Room tidak ditemukan." };

    if (!playerId || !reconnectToken) {
      return { ok: false, error: "Kredensial reconnect tidak lengkap." };
    }

    const existing = room.players.find(
      (p) => p.id === playerId && p.reconnectToken === reconnectToken,
    );
    if (!existing) {
      return {
        ok: false,
        error: "Sesi pemain tidak valid atau sudah berakhir.",
      };
    }

    const previousSocketId = existing.socketId;
    existing.socketId = socketId;
    existing.isConnected = true;
    this.clearHostMigration(room.code, existing.id);
    this.bumpVersion(room);

    return { ok: true, room, player: existing, previousSocketId };
  }

  removePlayer(roomCode, playerId) {
    const room = this.getRoom(roomCode);
    if (!room) return null;

    this.clearHostMigration(room.code, playerId);
    room.players = room.players.filter((player) => player.id !== playerId);

    if (room.players.length === 0) {
      this.clearRoomTimers(room.code);
      this.rooms.delete(room.code);
      return null;
    }

    if (room.hostId === playerId) {
      room.hostId =
        room.players.find((player) => player.isConnected)?.id ||
        room.players[0].id;
    }

    delete room.votes[playerId];
    room.phaseAcks = room.phaseAcks.filter((id) => id !== playerId);
    this.bumpVersion(room);
    return room;
  }

  schedulePhaseTimeout(roomCode, delayMs, callback) {
    this.clearPhaseTimeout(roomCode);
    const timer = setTimeout(() => {
      this.phaseTimers.delete(roomCode);
      const room = this.getRoom(roomCode);
      if (!room) return;
      callback(room);
    }, delayMs);
    timer.unref?.();
    this.phaseTimers.set(roomCode, timer);
  }

  clearPhaseTimeout(roomCode) {
    const timer = this.phaseTimers.get(roomCode);
    if (timer) {
      clearTimeout(timer);
      this.phaseTimers.delete(roomCode);
    }
  }

  scheduleTurnTimeout(roomCode, delayMs, callback) {
    this.clearTurnTimeout(roomCode);
    const safeDelay = Math.max(0, delayMs);
    const timer = setTimeout(() => {
      this.turnTimers.delete(roomCode);
      const room = this.getRoom(roomCode);
      if (!room) return;
      callback(room);
    }, safeDelay);
    timer.unref?.();
    this.turnTimers.set(roomCode, timer);
  }

  clearTurnTimeout(roomCode) {
    const timer = this.turnTimers.get(roomCode);
    if (timer) {
      clearTimeout(timer);
      this.turnTimers.delete(roomCode);
    }
  }

  scheduleHostMigration(roomCode, disconnectedPlayerId, onMigrated) {
    const room = this.getRoom(roomCode);
    if (!room || room.hostId !== disconnectedPlayerId) return;

    const key = `${roomCode}:${disconnectedPlayerId}`;
    this.clearHostMigration(roomCode, disconnectedPlayerId);

    const timer = setTimeout(() => {
      this.hostTimers.delete(key);
      const current = this.getRoom(roomCode);
      if (!current || current.hostId !== disconnectedPlayerId) return;
      const oldHost = current.players.find(
        (p) => p.id === disconnectedPlayerId,
      );
      if (!oldHost || oldHost.isConnected) return;

      const candidate = current.players.find((p) => p.isConnected);
      if (!candidate || candidate.id === current.hostId) return;

      current.hostId = candidate.id;
      this.bumpVersion(current);
      onMigrated?.(current);
    }, this.hostMigrationMs);
    timer.unref?.();

    this.hostTimers.set(key, timer);
  }

  clearHostMigration(roomCode, playerId) {
    const key = `${roomCode}:${playerId}`;
    const timer = this.hostTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.hostTimers.delete(key);
    }
  }

  clearRoomTimers(roomCode) {
    this.clearPhaseTimeout(roomCode);
    this.clearTurnTimeout(roomCode);
    const prefix = `${roomCode}:`;
    for (const [key, timer] of this.hostTimers.entries()) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.hostTimers.delete(key);
      }
    }
  }

  // Matches Flutter's RoomSnapshotDto JSON contract.
  // Secret roles/words stay hidden for alive players until game over.
  projectRoomSnapshot(room) {
    const isGameOver = room.phase === RoundPhase.GAME_OVER;
    const showVotes =
      room.phase === RoundPhase.ELIMINATION_REVEAL ||
      room.phase === RoundPhase.MR_WHITE_GUESS ||
      isGameOver;
    const currentSpeakerId =
      room.phase === RoundPhase.DISCUSSION &&
      !room.turnsComplete &&
      Array.isArray(room.turnOrder) &&
      room.turnIndex >= 0 &&
      room.turnIndex < room.turnOrder.length
        ? room.turnOrder[room.turnIndex]
        : null;

    return {
      roomCode: room.code,
      version: room.version,
      phase: room.phase,
      roundNumber: Math.max(1, room.roundNumber),
      hostId: room.hostId,
      settings: {
        playerCount: room.config.playerCount,
        undercoverCount: room.config.undercoverCount,
        mrWhiteCount: room.config.mrWhiteCount,
        category: room.config.category,
        useTimer: room.config.useTimer,
        totalRounds: room.config.totalRounds ?? 3,
      },
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        isAlive: p.isAlive,
        isHost: p.id === room.hostId,
        isConnected: p.isConnected,
        avatarEmoji: p.avatarEmoji,
        avatarColorValue: p.avatarColorValue,
        role: !p.isAlive || isGameOver ? p.role : null,
      })),
      activeWordPair:
        isGameOver && room.activeWordPair
          ? {
              id: room.activeWordPair.id,
              civilian: room.activeWordPair.civilian,
              undercover: room.activeWordPair.undercover,
            }
          : null,
      votes: showVotes ? { ...room.revealedVotes } : {},
      submittedVoterIds: Object.keys(room.votes),
      votingReadyPlayerIds:
        room.phase === RoundPhase.DISCUSSION && Array.isArray(room.phaseAcks)
          ? [...room.phaseAcks]
          : [],
      lobbyReadyPlayerIds:
        room.phase === RoundPhase.GAME_OVER && Array.isArray(room.phaseAcks)
          ? [...room.phaseAcks]
          : [],
      lastVoteResult: room.lastVoteResult
        ? {
            outcome: room.lastVoteResult.outcome,
            targetPlayerId: room.lastVoteResult.targetPlayerId ?? null,
            tiedPlayerIds: room.lastVoteResult.tiedPlayerIds ?? [],
            tally: room.lastVoteResult.tally ?? {},
          }
        : null,
      lastEliminatedPlayerId: room.lastEliminatedPlayerId,
      pendingMrWhitePlayerId: room.pendingMrWhitePlayerId,
      winner: room.winner,
      completedMatches: Number(room.completedMatches) || 0,
      leaderboard: Array.isArray(room.leaderboard)
        ? room.leaderboard.map((entry) => ({ ...entry }))
        : [],
      phaseEndsAtEpochMs: room.phaseEndsAt,
      currentSpeakerId,
      turnEndsAtEpochMs: room.turnsComplete ? null : (room.turnEndsAt ?? null),
      turnsComplete: Boolean(room.turnsComplete),
      turnOrder: Array.isArray(room.turnOrder) ? [...room.turnOrder] : [],
    };
  }

  // Matches Flutter's PrivatePlayerSecret payload.
  projectPrivateRole(room, player) {
    return {
      roomCode: room.code,
      playerId: player.id,
      role: player.role,
      secretWord: player.secretWord,
    };
  }

  startCleanupInterval() {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, room] of this.rooms.entries()) {
        if (now - room.updatedAt > this.ttlMs) {
          this.clearRoomTimers(code);
          this.rooms.delete(code);
        }
      }
    }, 60_000);
    this.cleanupTimer.unref?.();
  }
}
