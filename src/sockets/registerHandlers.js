import { RoundPhase } from "../game/types.js";
import { evaluateWinner, startRound, tallyVotes } from "../game/engine.js";

const ALLOWED_CONFIG_KEYS = new Set([
  "playerCount",
  "undercoverCount",
  "mrWhiteCount",
  "includeMrWhite",
  "selectedCategory",
  "useTimer",
  "timerSeconds",
]);

function sanitizeText(value, maxLen = 24) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function pickAllowedConfig(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return {};
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (ALLOWED_CONFIG_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function broadcastRoomState(io, roomManager, room) {
  for (const player of room.players) {
    if (!player.socketId || !player.isConnected) continue;
    const projected = roomManager.projectRoomStateForPlayer(room, player.id);
    io.to(player.socketId).emit("room:state", projected);
  }
}

function authenticatePlayer(room, playerToken) {
  if (!room || typeof playerToken !== "string" || !playerToken) return null;
  return room.players.find((p) => p.token === playerToken) || null;
}

export function registerHandlers(io, socket, roomManager, wordBank) {
  let boundRoomCode = null;
  let boundPlayerId = null;

  socket.on("room:create", ({ name, config } = {}, cb) => {
    const cleanName = sanitizeText(name, 24) || "Host";
    const safeConfig = pickAllowedConfig(config);

    const { room, playerId, playerToken } = roomManager.createRoom({
      hostName: cleanName,
      socketId: socket.id,
      config: safeConfig,
    });
    boundRoomCode = room.code;
    boundPlayerId = playerId;
    socket.join(room.code);

    const state = roomManager.projectRoomStateForPlayer(room, playerId);
    cb?.({ ok: true, code: room.code, playerId, playerToken, state });
  });

  socket.on("room:join", ({ code, name, playerToken } = {}, cb) => {
    const cleanCode = sanitizeText(code, 12).toUpperCase();
    const cleanName = sanitizeText(name, 24) || "Player";
    const cleanToken =
      typeof playerToken === "string" ? playerToken.trim() : "";

    const res = roomManager.joinOrReconnect(cleanCode, {
      name: cleanName,
      playerToken: cleanToken,
      socketId: socket.id,
    });
    if (!res.ok) return cb?.({ ok: false, error: res.error });

    boundRoomCode = res.room.code;
    boundPlayerId = res.playerId;
    socket.join(res.room.code);

    broadcastRoomState(io, roomManager, res.room);
    const state = roomManager.projectRoomStateForPlayer(res.room, res.playerId);
    cb?.({
      ok: true,
      code: res.room.code,
      playerId: res.playerId,
      playerToken: res.playerToken,
      reconnected: res.reconnected,
      state,
    });
  });

  socket.on("lobby:updateConfig", ({ code, playerToken, patch } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({
        ok: false,
        error: "Hanya host yang bisa mengubah konfigurasi.",
      });
    }
    if (room.phase !== RoundPhase.LOBBY) {
      return cb?.({
        ok: false,
        error: "Konfigurasi hanya bisa diubah saat di lobby.",
      });
    }

    const safePatch = pickAllowedConfig(patch);
    room.config = { ...room.config, ...safePatch };
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("game:start", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({ ok: false, error: "Hanya host yang bisa memulai game." });
    }

    const res = startRound(room, wordBank);
    if (!res.ok) return cb?.({ ok: false, error: res.error });
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("reveal:setShown", ({ code, playerToken, shown } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || room.phase !== RoundPhase.REVEAL) {
      return cb?.({ ok: false, error: "Fase reveal tidak aktif." });
    }
    if (room.revealOrder[room.revealIndex] !== actor.id) {
      return cb?.({ ok: false, error: "Bukan giliran reveal kamu." });
    }
    room.isCurrentRoleRevealed = Boolean(shown);
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("reveal:next", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || room.phase !== RoundPhase.REVEAL) {
      return cb?.({ ok: false, error: "Fase reveal tidak aktif." });
    }
    if (
      room.revealOrder[room.revealIndex] !== actor.id &&
      actor.id !== room.hostId
    ) {
      return cb?.({ ok: false, error: "Tidak berhak lanjut giliran." });
    }

    room.isCurrentRoleRevealed = false;
    room.revealIndex += 1;
    if (room.revealIndex >= room.revealOrder.length) {
      room.phase = RoundPhase.DISCUSSION;
      room.phaseEndsAt = room.config.useTimer
        ? Date.now() + room.config.timerSeconds * 1000
        : null;
    }
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("discussion:startVoting", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({ ok: false, error: "Hanya host yang bisa memulai voting." });
    }
    if (room.phase !== RoundPhase.DISCUSSION) {
      return cb?.({
        ok: false,
        error: "Voting hanya bisa dimulai saat diskusi.",
      });
    }

    room.phase = RoundPhase.VOTING;
    room.votes = {};
    room.phaseEndsAt = null;
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("voting:cast", ({ code, playerToken, targetId } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || !actor.isAlive || room.phase !== RoundPhase.VOTING) {
      return cb?.({ ok: false, error: "Tidak bisa vote saat ini." });
    }
    const cleanTargetId = sanitizeText(targetId, 64);
    if (!cleanTargetId) {
      return cb?.({ ok: false, error: "Target vote tidak valid." });
    }
    const target = room.players.find(
      (p) => p.id === cleanTargetId && p.isAlive,
    );
    if (!target) return cb?.({ ok: false, error: "Target vote tidak valid." });

    room.votes[actor.id] = target.id;
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("voting:submit", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({ ok: false, error: "Hanya host yang bisa menutup voting." });
    }
    if (room.phase !== RoundPhase.VOTING) {
      return cb?.({ ok: false, error: "Fase voting tidak aktif." });
    }

    tallyVotes(room);
    if (room.phase === RoundPhase.ELIMINATION_REVEAL) {
      const winner = evaluateWinner(room);
      if (winner) {
        room.winner = winner;
        room.phase = RoundPhase.GAME_OVER;
      }
    }
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("elimination:ack", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({ ok: false, error: "Hanya host yang bisa melanjutkan." });
    }
    if (room.phase !== RoundPhase.ELIMINATION_REVEAL) {
      return cb?.({ ok: false, error: "Fase eliminasi tidak aktif." });
    }

    const winner = evaluateWinner(room);
    if (winner) {
      room.winner = winner;
      room.phase = RoundPhase.GAME_OVER;
    } else {
      room.phase = RoundPhase.DISCUSSION;
      room.phaseEndsAt = room.config.useTimer
        ? Date.now() + room.config.timerSeconds * 1000
        : null;
    }
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("mrWhite:guess", ({ code, playerToken, guess } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || room.phase !== RoundPhase.MR_WHITE_GUESS) {
      return cb?.({ ok: false, error: "Fase tebakan Mr. White tidak aktif." });
    }
    if (room.pendingMrWhitePlayerId !== actor.id) {
      return cb?.({ ok: false, error: "Bukan giliran tebakan kamu." });
    }

    const cleanGuess = sanitizeText(guess, 60).toLowerCase();
    const civilianWord = (room.activeWordPair?.civilian || "")
      .trim()
      .toLowerCase();
    room.pendingMrWhitePlayerId = null;

    if (civilianWord && cleanGuess === civilianWord) {
      room.winner = "mrWhite";
      room.phase = RoundPhase.GAME_OVER;
    } else {
      const winner = evaluateWinner(room);
      room.winner = winner;
      room.phase = winner ? RoundPhase.GAME_OVER : RoundPhase.DISCUSSION;
    }
    room.updatedAt = Date.now();
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("game:rematch", ({ code, playerToken } = {}, cb) => {
    const room = roomManager.getRoom(code);
    const actor = authenticatePlayer(room, playerToken);
    if (!room || !actor || actor.id !== room.hostId) {
      return cb?.({
        ok: false,
        error: "Hanya host yang bisa memulai ronde baru.",
      });
    }
    const res = startRound(room, wordBank);
    if (!res.ok) return cb?.({ ok: false, error: res.error });
    broadcastRoomState(io, roomManager, room);
    cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    if (!boundRoomCode || !boundPlayerId) return;
    const room = roomManager.getRoom(boundRoomCode);
    if (!room) return;

    const player = room.players.find((p) => p.id === boundPlayerId);
    if (player && player.socketId === socket.id) {
      player.isConnected = false;
      player.socketId = null;
      room.updatedAt = Date.now();
      broadcastRoomState(io, roomManager, room);

      roomManager.scheduleHostMigration(room.code, player.id, (updatedRoom) => {
        broadcastRoomState(io, roomManager, updatedRoom);
      });
    }
  });
}
