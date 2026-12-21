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

export class RoomManager {
  constructor({ ttlMs, hostMigrationMs }) {
    this.ttlMs = ttlMs;
    this.hostMigrationMs = hostMigrationMs;
    this.rooms = new Map();
    this.cleanupTimer = null;
    this.hostTimers = new Map();
  }

  createRoom({ hostName, socketId, config = {} }) {
    let code = makeRoomCode();
    while (this.rooms.has(code)) code = makeRoomCode();

    const hostId = crypto.randomUUID();
    const hostToken = crypto.randomUUID();
    const now = Date.now();

    const room = {
      code,
      hostId,
      phase: RoundPhase.LOBBY,
      roundNumber: 0,
      config: { ...createDefaultConfig(), ...config },
      players: [
        {
          id: hostId,
          token: hostToken,
          name: (hostName || "Host").trim().slice(0, 24),
          socketId,
          isConnected: true,
          isSeatReserved: true,
          isAlive: true,
          role: null,
          secretWord: null,
        },
      ],
      activeWordPair: null,
      usedPairIds: [],
      revealOrder: [],
      revealIndex: 0,
      isCurrentRoleRevealed: false,
      votes: {},
      lastVoteResult: null,
      lastEliminatedPlayerId: null,
      pendingMrWhitePlayerId: null,
      winner: null,
      phaseEndsAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.rooms.set(code, room);
    return { room, playerId: hostId, playerToken: hostToken };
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

  joinOrReconnect(code, { name, playerToken, socketId }) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: "Room tidak ditemukan." };

    room.updatedAt = Date.now();

    if (playerToken) {
      const existing = room.players.find((p) => p.token === playerToken);
      if (existing) {
        existing.socketId = socketId;
        existing.isConnected = true;
        this.clearHostMigration(room.code, existing.id);
        return {
          ok: true,
          room,
          playerId: existing.id,
          playerToken: existing.token,
          reconnected: true,
        };
      }
    }

    const playerId = crypto.randomUUID();
    const token = crypto.randomUUID();
    room.players.push({
      id: playerId,
      token,
      name: (name || "Player").trim().slice(0, 24),
      socketId,
      isConnected: true,
      isSeatReserved: true,
      isAlive: true,
      role: null,
      secretWord: null,
    });

    return { ok: true, room, playerId, playerToken: token, reconnected: false };
  }

  scheduleHostMigration(roomCode, disconnectedPlayerId, onMigrated) {
    const room = this.getRoom(roomCode);
    if (!room || room.hostId !== disconnectedPlayerId) return;

    const key = `${roomCode}:${disconnectedPlayerId}`;
    this.clearHostMigration(roomCode, disconnectedPlayerId);

    const timer = setTimeout(() => {
      this.hostTimers.delete(key);
      const current = this.getRoom(roomCode);
      if (!current) return;
      const oldHost = current.players.find(
        (p) => p.id === disconnectedPlayerId,
      );
      if (oldHost?.isConnected) return;

      const candidate = current.players.find((p) => p.isConnected);
      if (!candidate) return;

      current.hostId = candidate.id;
      current.updatedAt = Date.now();
      onMigrated?.(current);
    }, this.hostMigrationMs);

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

  projectRoomStateForPlayer(room, viewerPlayerId) {
    const isGameOver = room.phase === RoundPhase.GAME_OVER;

    return {
      code: room.code,
      hostId: room.hostId,
      phase: room.phase,
      roundNumber: room.roundNumber,
      config: room.config,
      revealIndex: room.revealIndex,
      currentRevealPlayerId: room.revealOrder[room.revealIndex] || null,
      isCurrentRoleRevealed: room.isCurrentRoleRevealed,
      votedPlayerIds: Object.keys(room.votes),
      lastVoteResult: room.lastVoteResult,
      lastEliminatedPlayerId: room.lastEliminatedPlayerId,
      pendingMrWhitePlayerId: room.pendingMrWhitePlayerId,
      winner: room.winner,
      phaseEndsAt: room.phaseEndsAt,
      players: room.players.map((p) => {
        const isSelf = p.id === viewerPlayerId;
        const revealRole =
          isSelf ||
          isGameOver ||
          (!p.isAlive && room.phase === RoundPhase.ELIMINATION_REVEAL);
        return {
          id: p.id,
          name: p.name,
          isConnected: p.isConnected,
          isAlive: p.isAlive,
          role: revealRole ? p.role : null,
          secretWord: isSelf ? p.secretWord : null,
        };
      }),
    };
  }

  startCleanupInterval() {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, room] of this.rooms.entries()) {
        if (now - room.updatedAt > this.ttlMs) {
          this.rooms.delete(code);
        }
      }
    }, 60_000);
    this.cleanupTimer.unref?.();
  }
}
