import crypto from "node:crypto";
import { RoundPhase } from "../game/types.js";
import {
  clearDiscussionTurns,
  completeEliminationReveal,
  initDiscussionTurns,
  resolveMrWhiteGuess,
  startRound,
  tallyVotes,
} from "../game/engine.js";

function sanitizeText(value, maxLen = 24) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function normalizeRoomCode(value) {
  return sanitizeText(value, 12).toUpperCase();
}

function emitRoomError(socket, message) {
  socket.emit("room_error", { message });
}

function emitSnapshot(io, roomManager, room) {
  const snapshot = roomManager.projectRoomSnapshot(room);
  io.to(room.code).emit("room_snapshot", snapshot);
}

function emitPrivateRoleToPlayer(io, roomManager, room, player) {
  if (!player.socketId || !player.isConnected || !player.role) return;
  io.to(player.socketId).emit(
    "private_role",
    roomManager.projectPrivateRole(room, player),
  );
}

function emitAllPrivateRoles(io, roomManager, room) {
  for (const player of room.players) {
    emitPrivateRoleToPlayer(io, roomManager, room, player);
  }
}

function findBoundActor(roomManager, roomCode, playerId, socketId) {
  if (!roomCode || !playerId) return { room: null, actor: null };
  const room = roomManager.getRoom(roomCode);
  if (!room) return { room: null, actor: null };
  const actor = room.players.find(
    (p) => p.id === playerId && p.socketId === socketId,
  );
  if (!actor) return { room, actor: null };
  return { room, actor };
}

function scheduleTurnTimeout(io, roomManager, room) {
  if (room.phase !== RoundPhase.DISCUSSION || room.turnsComplete || !room.turnEndsAt) {
    roomManager.clearTurnTimeout(room.code);
    return;
  }
  const delayMs = Math.max(0, room.turnEndsAt - Date.now());
  roomManager.scheduleTurnTimeout(room.code, delayMs, (currentRoom) => {
    if (currentRoom.phase !== RoundPhase.DISCUSSION || currentRoom.turnsComplete) return;
    advanceChatTurn(io, roomManager, currentRoom);
  });
}

function advanceChatTurn(io, roomManager, room) {
  roomManager.clearTurnTimeout(room.code);
  const aliveConnected = room.players.filter(
    (p) => p.isAlive && p.isConnected,
  );
  // Jika tersisa <= 1 pemain hidup yang terhubung, hentikan rotasi giliran chat.
  if (aliveConnected.length <= 1) {
    room.turnIndex = 0;
    room.turnsComplete = true;
    room.turnEndsAt = null;
    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
    return;
  }

  const order = Array.isArray(room.turnOrder) ? room.turnOrder : [];
  if (order.length === 0) {
    room.turnIndex = 0;
    room.turnsComplete = true;
    room.turnEndsAt = null;
    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
    return;
  }

  let nextIndex = -1;
  const startIndex = Number.isInteger(room.turnIndex) ? room.turnIndex : -1;
  for (let step = 1; step <= order.length; step += 1) {
    const candidateIndex = (startIndex + step) % order.length;
    const candidate = room.players.find((p) => p.id === order[candidateIndex]);
    if (candidate && candidate.isAlive && candidate.isConnected) {
      nextIndex = candidateIndex;
      break;
    }
  }

  if (nextIndex < 0) {
    room.turnIndex = 0;
    room.turnsComplete = true;
    room.turnEndsAt = null;
  } else {
    room.turnIndex = nextIndex;
    room.turnsComplete = false;
    room.turnEndsAt = Date.now() + (room.config.turnDurationSeconds || 25) * 1000;
    scheduleTurnTimeout(io, roomManager, room);
  }

  roomManager.bumpVersion(room);
  emitSnapshot(io, roomManager, room);
}

function scheduleEliminationAdvance(io, roomManager, room) {
  roomManager.schedulePhaseTimeout(
    room.code,
    roomManager.eliminationRevealMs,
    (currentRoom) => {
      if (currentRoom.phase !== RoundPhase.ELIMINATION_REVEAL) return;
      completeEliminationReveal(currentRoom);
      if (currentRoom.phase === RoundPhase.DISCUSSION) {
        scheduleTurnTimeout(io, roomManager, currentRoom);
      }
      roomManager.bumpVersion(currentRoom);
      emitSnapshot(io, roomManager, currentRoom);
    },
  );
}

export function registerHandlers(io, socket, roomManager, wordBank) {
  let boundRoomCode = null;
  let boundPlayerId = null;

  function bindSocketToPlayer(roomCode, playerId) {
    if (boundRoomCode && boundRoomCode !== roomCode) {
      socket.leave(boundRoomCode);
    }
    boundRoomCode = roomCode;
    boundPlayerId = playerId;
    socket.join(roomCode);
  }

  socket.on(
    "create_room",
    ({ name, avatarEmoji, avatarColorValue, settings } = {}, cb) => {
      const cleanName = sanitizeText(name, 24) || "Host";
      const safeSettings =
        settings && typeof settings === "object" && !Array.isArray(settings)
          ? settings
          : {};

      const { room, playerId, reconnectToken } = roomManager.createRoom({
        hostName: cleanName,
        avatarEmoji,
        avatarColorValue,
        socketId: socket.id,
        config: safeSettings,
      });

      bindSocketToPlayer(room.code, playerId);

      cb?.({
        ok: true,
        roomCode: room.code,
        playerId,
        reconnectToken,
      });

      emitSnapshot(io, roomManager, room);
    },
  );

  socket.on(
    "join_room",
    ({ roomCode, name, avatarEmoji, avatarColorValue } = {}, cb) => {
      const code = normalizeRoomCode(roomCode);
      const cleanName = sanitizeText(name, 24) || "Player";

      const res = roomManager.joinRoom(code, {
        name: cleanName,
        avatarEmoji,
        avatarColorValue,
        socketId: socket.id,
      });

      if (!res.ok) {
        cb?.({ ok: false, message: res.error });
        emitRoomError(socket, res.error);
        return;
      }

      bindSocketToPlayer(res.room.code, res.playerId);

      cb?.({
        ok: true,
        roomCode: res.room.code,
        playerId: res.playerId,
        reconnectToken: res.reconnectToken,
      });

      emitSnapshot(io, roomManager, res.room);
    },
  );

  socket.on("check_reconnect", ({ roomCode, playerId, reconnectToken } = {}, cb) => {
    const code = normalizeRoomCode(roomCode);
    const cleanPlayerId = sanitizeText(playerId, 64);
    const cleanToken = sanitizeText(reconnectToken, 128);
    const room = roomManager.getRoom(code);
    if (!room) {
      cb?.({ ok: false, message: "Room sudah berakhir atau tidak ditemukan." });
      return;
    }
    const existing = room.players.find(
      (p) => p.id === cleanPlayerId && p.reconnectToken === cleanToken,
    );
    if (!existing) {
      cb?.({ ok: false, message: "Sesi pemain tidak lagi berlaku." });
      return;
    }
    cb?.({
      ok: true,
      roomCode: room.code,
      phase: room.phase,
      roundNumber: Math.max(1, room.roundNumber),
      playerName: existing.name,
    });
  });

  socket.on("request_room_sync", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) return;
    socket.join(room.code);
    socket.emit("room_snapshot", roomManager.projectRoomSnapshot(room));
    if (room.phase !== RoundPhase.LOBBY && actor.role) {
      emitPrivateRoleToPlayer(io, roomManager, room, actor);
    }
  });

  socket.on("reconnect_room", ({ roomCode, playerId, reconnectToken } = {}, cb) => {
    const code = normalizeRoomCode(roomCode);
    const cleanPlayerId = sanitizeText(playerId, 64);
    const cleanToken = sanitizeText(reconnectToken, 128);

    const res = roomManager.reconnectPlayer(code, {
      playerId: cleanPlayerId,
      reconnectToken: cleanToken,
      socketId: socket.id,
    });

    if (!res.ok) {
      cb?.({ ok: false, message: res.error });
      emitRoomError(socket, res.error);
      return;
    }

    if (res.previousSocketId && res.previousSocketId !== socket.id) {
      const oldSocket = io.sockets.sockets.get(res.previousSocketId);
      if (oldSocket) {
        oldSocket.leave(res.room.code);
      }
    }

    bindSocketToPlayer(res.room.code, res.player.id);
    cb?.({
      ok: true,
      roomCode: res.room.code,
      playerId: res.player.id,
      reconnectToken: res.player.reconnectToken,
      phase: res.room.phase,
    });
    emitSnapshot(io, roomManager, res.room);

    if (res.room.phase !== RoundPhase.LOBBY && res.player.role) {
      emitPrivateRoleToPlayer(io, roomManager, res.room, res.player);
    }
  });

  socket.on("start_game", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (actor.id !== room.hostId) {
      emitRoomError(socket, "Hanya host yang bisa memulai permainan.");
      return;
    }
    if (room.phase !== RoundPhase.LOBBY) {
      emitRoomError(socket, "Permainan sudah dimulai.");
      return;
    }

    const res = startRound(room, wordBank);
    if (!res.ok) {
      emitRoomError(socket, res.error);
      return;
    }

    roomManager.clearPhaseTimeout(room.code);
    roomManager.bumpVersion(room);
    emitAllPrivateRoles(io, roomManager, room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("advance_reveal", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (room.phase !== RoundPhase.REVEAL) {
      emitRoomError(socket, "Fase reveal tidak aktif.");
      return;
    }

    if (!room.phaseAcks.includes(actor.id)) {
      room.phaseAcks.push(actor.id);
    }

    const activePlayers = room.players.filter((p) => p.isConnected);
    const allReady =
      activePlayers.length > 0 &&
      activePlayers.every((p) => room.phaseAcks.includes(p.id));

    if (allReady) {
      room.phase = RoundPhase.DISCUSSION;
      room.phaseAcks = [];
      room.phaseEndsAt = room.config.useTimer
        ? Date.now() + room.config.timerSeconds * 1000
        : null;
      initDiscussionTurns(room);
      scheduleTurnTimeout(io, roomManager, room);
    }

    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("start_voting", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (room.phase !== RoundPhase.DISCUSSION) {
      emitRoomError(socket, "Voting hanya bisa dimulai saat diskusi.");
      return;
    }

    const timerExpired =
      room.config.useTimer &&
      room.phaseEndsAt != null &&
      Date.now() >= room.phaseEndsAt;

    if (!actor.isAlive && !timerExpired) {
      emitRoomError(
        socket,
        "Pemain yang sudah tereliminasi tidak bisa menekan siap voting.",
      );
      return;
    }

    if (actor.isAlive && !room.phaseAcks.includes(actor.id)) {
      room.phaseAcks.push(actor.id);
    }

    const aliveConnected = room.players.filter(
      (p) => p.isAlive && p.isConnected,
    );
    const allReady =
      aliveConnected.length > 0 &&
      aliveConnected.every((p) => room.phaseAcks.includes(p.id));

    if (allReady || timerExpired) {
      room.phase = RoundPhase.VOTING;
      room.phaseAcks = [];
      room.votes = {};
      room.revealedVotes = {};
      room.phaseEndsAt = null;
      roomManager.clearTurnTimeout(room.code);
      clearDiscussionTurns(room);
    }

    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on(
    "send_chat_message",
    ({ roomCode, text, clientMessageId } = {}) => {
      const code = normalizeRoomCode(roomCode) || boundRoomCode;
      const { room, actor } = findBoundActor(
        roomManager,
        code,
        boundPlayerId,
        socket.id,
      );
      if (!room || !actor) {
        emitRoomError(socket, "Sesi pemain tidak ditemukan.");
        return;
      }
      if (room.phase !== RoundPhase.DISCUSSION) {
        emitRoomError(socket, "Chat hanya bisa dikirim saat sesi diskusi.");
        return;
      }
      if (!actor.isAlive) {
        emitRoomError(
          socket,
          "Pemain yang sudah tereliminasi tidak bisa mengirim pesan.",
        );
        return;
      }

      const cleanText = sanitizeText(text, 300);
      if (!cleanText) return;

      if (!room.turnsComplete) {
        const order = Array.isArray(room.turnOrder) ? room.turnOrder : [];
        const currentSpeakerId =
          room.turnIndex >= 0 && room.turnIndex < order.length
            ? order[room.turnIndex]
            : null;
        if (currentSpeakerId && currentSpeakerId !== actor.id) {
          emitRoomError(socket, "Bukan giliran kamu untuk mengirim pesan.");
          return;
        }
      }

      const cleanClientId = sanitizeText(clientMessageId, 96);
      io.to(room.code).emit("chat_message", {
        id: cleanClientId || crypto.randomUUID(),
        clientMessageId: cleanClientId || null,
        roomCode: room.code,
        senderId: actor.id,
        senderName: actor.name,
        avatarEmoji: actor.avatarEmoji ?? null,
        avatarColorValue: actor.avatarColorValue ?? null,
        text: cleanText,
        timestamp: Date.now(),
      });

      if (!room.turnsComplete) {
        advanceChatTurn(io, roomManager, room);
      }
    },
  );

  socket.on("submit_vote", ({ roomCode, targetPlayerId } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (room.phase !== RoundPhase.VOTING) {
      emitRoomError(socket, "Fase voting tidak aktif.");
      return;
    }
    if (!actor.isAlive) {
      emitRoomError(socket, "Pemain yang sudah tereliminasi tidak bisa voting.");
      return;
    }

    const cleanTargetId = sanitizeText(targetPlayerId, 64);
    if (cleanTargetId === actor.id) {
      emitRoomError(socket, "Kamu tidak bisa memilih dirimu sendiri.");
      return;
    }
    const target = room.players.find(
      (p) => p.id === cleanTargetId && p.isAlive,
    );
    if (!target) {
      emitRoomError(socket, "Target voting tidak valid.");
      return;
    }

    room.votes[actor.id] = target.id;

    const alivePlayers = room.players.filter((p) => p.isAlive);
    const allVoted =
      alivePlayers.length > 0 &&
      alivePlayers.every((p) => Boolean(room.votes[p.id]));

    if (allVoted) {
      const tallyOutcome = tallyVotes(room);
      if (tallyOutcome.nextPhase === RoundPhase.DISCUSSION) {
        scheduleTurnTimeout(io, roomManager, room);
      }
      roomManager.bumpVersion(room);
      emitSnapshot(io, roomManager, room);

      if (tallyOutcome.nextPhase === RoundPhase.ELIMINATION_REVEAL) {
        scheduleEliminationAdvance(io, roomManager, room);
      }
      return;
    }

    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("submit_mr_white_guess", ({ roomCode, guess } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (room.phase !== RoundPhase.MR_WHITE_GUESS) {
      emitRoomError(socket, "Fase tebakan Mr. White tidak aktif.");
      return;
    }
    if (room.pendingMrWhitePlayerId !== actor.id) {
      emitRoomError(socket, "Bukan giliran tebakan kamu.");
      return;
    }

    resolveMrWhiteGuess(room, guess);
    if (room.phase === RoundPhase.DISCUSSION) {
      scheduleTurnTimeout(io, roomManager, room);
    }
    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("rematch", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    const { room, actor } = findBoundActor(
      roomManager,
      code,
      boundPlayerId,
      socket.id,
    );
    if (!room || !actor) {
      emitRoomError(socket, "Sesi pemain tidak ditemukan.");
      return;
    }
    if (actor.id !== room.hostId) {
      emitRoomError(socket, "Hanya host yang bisa memulai ronde baru.");
      return;
    }
    if (room.phase !== RoundPhase.GAME_OVER) {
      emitRoomError(socket, "Rematch hanya bisa dilakukan setelah ronde selesai.");
      return;
    }

    const res = startRound(room, wordBank);
    if (!res.ok) {
      emitRoomError(socket, res.error);
      return;
    }

    roomManager.clearPhaseTimeout(room.code);
    roomManager.bumpVersion(room);
    emitAllPrivateRoles(io, roomManager, room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("leave_room", ({ roomCode } = {}) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    if (!code || !boundPlayerId) return;

    socket.leave(code);
    const updated = roomManager.removePlayer(code, boundPlayerId);
    if (code === boundRoomCode) {
      boundRoomCode = null;
      boundPlayerId = null;
    }
    if (updated) {
      emitSnapshot(io, roomManager, updated);
    }
  });

  socket.on("disconnect", () => {
    if (!boundRoomCode || !boundPlayerId) return;
    const room = roomManager.getRoom(boundRoomCode);
    if (!room) return;

    const player = room.players.find((p) => p.id === boundPlayerId);
    if (player && player.socketId === socket.id) {
      player.isConnected = false;
      player.socketId = null;

      if (room.phase === RoundPhase.DISCUSSION && !room.turnsComplete) {
        const aliveConnected = room.players.filter(
          (p) => p.isAlive && p.isConnected,
        );
        const currentSpeakerId =
          Array.isArray(room.turnOrder) &&
          room.turnIndex >= 0 &&
          room.turnIndex < room.turnOrder.length
            ? room.turnOrder[room.turnIndex]
            : null;
        if (aliveConnected.length <= 1) {
          roomManager.clearTurnTimeout(room.code);
          room.turnsComplete = true;
          room.turnEndsAt = null;
        } else if (currentSpeakerId === player.id) {
          advanceChatTurn(io, roomManager, room);
          return;
        }
      }

      roomManager.bumpVersion(room);
      emitSnapshot(io, roomManager, room);

      roomManager.scheduleHostMigration(room.code, player.id, (updatedRoom) => {
        emitSnapshot(io, roomManager, updatedRoom);
      });
    }
  });
}
