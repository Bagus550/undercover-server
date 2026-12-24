import crypto from "node:crypto";
import { Role, RoundPhase } from "../game/types.js";
import {
  clearDiscussionTurns,
  completeEliminationReveal,
  evaluateWinner,
  initDiscussionTurns,
  resetRoomToLobby,
  resolveMrWhiteGuess,
  startRound,
  syncConfigToPlayerCount,
  tallyVotes,
} from "../game/engine.js";

function sanitizeText(value, maxLen = 24) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function normalizeRoomCode(value) {
  return sanitizeText(value, 12).toUpperCase();
}

function emitRoomNotice(io, room, message) {
  if (!room || room.phase === RoundPhase.LOBBY) return;
  io.to(room.code).emit("room_notice", {
    roomCode: room.code,
    message,
    timestamp: Date.now(),
  });
}

function tryReassignLeavingInfiltrator(io, roomManager, room, leavingPlayer) {
  if (
    !leavingPlayer ||
    !leavingPlayer.isAlive ||
    (leavingPlayer.role !== Role.UNDERCOVER &&
      leavingPlayer.role !== Role.MR_WHITE)
  ) {
    return false;
  }
  if (
    room.phase === RoundPhase.LOBBY ||
    room.phase === RoundPhase.GAME_OVER ||
    room.phase === RoundPhase.MR_WHITE_GUESS
  ) {
    return false;
  }
  if (room.players.length < 3) {
    return false;
  }

  let candidates = room.players.filter(
    (p) => p.isAlive && p.isConnected && p.role === Role.CIVILIAN,
  );
  if (candidates.length === 0) {
    candidates = room.players.filter(
      (p) => p.isAlive && p.role === Role.CIVILIAN,
    );
  }
  // Butuh minimal 2 Civilian hidup agar setelah 1 diganti tetap tersisa >= 1 Civilian.
  if (candidates.length < 2) {
    return false;
  }

  const chosen = candidates[Math.floor(Math.random() * candidates.length)];
  const newRole = leavingPlayer.role;
  const newSecretWord =
    newRole === Role.UNDERCOVER
      ? (room.activeWordPair?.undercover ?? null)
      : null;

  chosen.role = newRole;
  chosen.secretWord = newSecretWord;

  emitPrivateRoleToPlayer(io, roomManager, room, chosen);
  if (chosen.socketId && chosen.isConnected) {
    io.to(chosen.socketId).emit("role_reassigned", {
      roomCode: room.code,
      playerId: chosen.id,
      role: chosen.role,
      secretWord: chosen.secretWord,
      replacedName: leavingPlayer.name || "Pemain",
    });
  }
  return true;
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
  if (
    room.phase !== RoundPhase.DISCUSSION ||
    room.turnsComplete ||
    !room.turnEndsAt
  ) {
    roomManager.clearTurnTimeout(room.code);
    return;
  }
  const delayMs = Math.max(0, room.turnEndsAt - Date.now());
  roomManager.scheduleTurnTimeout(room.code, delayMs, (currentRoom) => {
    if (
      currentRoom.phase !== RoundPhase.DISCUSSION ||
      currentRoom.turnsComplete
    )
      return;
    advanceChatTurn(io, roomManager, currentRoom);
  });
}

function advanceChatTurn(io, roomManager, room) {
  roomManager.clearTurnTimeout(room.code);
  const aliveConnected = room.players.filter((p) => p.isAlive && p.isConnected);
  if (aliveConnected.length <= 1) {
    room.turnIndex = 0;
    room.turnsComplete = false;
    room.turnEndsAt = null;
    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
    return;
  }

  // Jaga turnOrder tetap sinkron dengan pemain hidup & terhubung
  const connectedIds = aliveConnected.map((p) => p.id);
  const currentOrder = Array.isArray(room.turnOrder) ? room.turnOrder : [];
  const nextOrder = currentOrder.filter((id) => connectedIds.includes(id));
  for (const id of connectedIds) {
    if (!nextOrder.includes(id)) nextOrder.push(id);
  }
  room.turnOrder = nextOrder;

  const startIndex = Number.isInteger(room.turnIndex) ? room.turnIndex : -1;
  const nextIndex = (startIndex + 1) % room.turnOrder.length;

  room.turnIndex = nextIndex;
  room.turnsComplete = false;
  room.turnEndsAt = Date.now() + (room.config.turnDurationSeconds || 25) * 1000;
  scheduleTurnTimeout(io, roomManager, room);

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

function getVotingVoters(room) {
  return room.players.filter((p) => p.isAlive && p.isConnected);
}

function scheduleVotingTimeout(io, roomManager, room) {
  if (room.phase !== RoundPhase.VOTING || !room.phaseEndsAt) {
    roomManager.clearPhaseTimeout(room.code);
    return;
  }
  const delayMs = Math.max(0, room.phaseEndsAt - Date.now());
  roomManager.schedulePhaseTimeout(room.code, delayMs, (currentRoom) => {
    if (currentRoom.phase !== RoundPhase.VOTING) return;
    const tallyOutcome = tallyVotes(currentRoom);
    if (tallyOutcome.nextPhase === RoundPhase.DISCUSSION) {
      scheduleTurnTimeout(io, roomManager, currentRoom);
    }
    roomManager.bumpVersion(currentRoom);
    emitSnapshot(io, roomManager, currentRoom);
    if (tallyOutcome.nextPhase === RoundPhase.ELIMINATION_REVEAL) {
      scheduleEliminationAdvance(io, roomManager, currentRoom);
    }
  });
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

  socket.on(
    "check_reconnect",
    ({ roomCode, playerId, reconnectToken } = {}, cb) => {
      const code = normalizeRoomCode(roomCode);
      const cleanPlayerId = sanitizeText(playerId, 64);
      const cleanToken = sanitizeText(reconnectToken, 128);
      const room = roomManager.getRoom(code);
      if (!room) {
        cb?.({
          ok: false,
          message: "Room sudah berakhir atau tidak ditemukan.",
        });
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
    },
  );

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

  socket.on(
    "reconnect_room",
    ({ roomCode, playerId, reconnectToken } = {}, cb) => {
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

      socket.join(res.room.code);
      bindSocketToPlayer(res.room.code, res.player.id);
      cb?.({
        ok: true,
        roomCode: res.room.code,
        playerId: res.player.id,
        reconnectToken: res.player.reconnectToken,
        phase: res.room.phase,
      });
      console.log("[RECONNECT_SNAP]", {
        code: res.room.code,
        playerId: res.player.id,
        version: res.room.version,
        phase: res.room.phase,
        roundNumber: res.room.roundNumber,
        completedMatches: res.room.completedMatches,
        lb0: res.room.leaderboard?.[0] ?? null,
      });

      emitSnapshot(io, roomManager, res.room);
      if (res.room.phase !== RoundPhase.LOBBY) {
        socket.emit(
          "private_role",
          roomManager.projectPrivateRole(res.room, res.player),
        );
      }
    },
  );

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
      const votingSeconds = Math.max(
        30,
        Math.min(room.config.timerSeconds || 60, 120),
      );
      const VOTING_SECONDS = 20;
      room.phase = RoundPhase.VOTING;
      room.phaseAcks = [];
      room.votes = {};
      room.revealedVotes = {};
      room.phaseEndsAt = Date.now() + VOTING_SECONDS * 1000;
      roomManager.clearTurnTimeout(room.code);
      clearDiscussionTurns(room);
      scheduleVotingTimeout(io, roomManager, room);
    }

    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("send_chat_message", ({ roomCode, text, clientMessageId } = {}) => {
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

    const order = Array.isArray(room.turnOrder) ? room.turnOrder : [];
    const currentSpeakerId =
      room.turnIndex >= 0 && room.turnIndex < order.length
        ? order[room.turnIndex]
        : null;

    if (!currentSpeakerId || currentSpeakerId !== actor.id) {
      emitRoomError(socket, "Bukan giliran kamu untuk mengirim pesan.");
      return;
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
  });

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
      emitRoomError(
        socket,
        "Pemain yang sudah tereliminasi tidak bisa voting.",
      );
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

    const activeVoters = room.players.filter((p) => p.isAlive && p.isConnected);
    const allVoted =
      activeVoters.length > 0 &&
      activeVoters.every((p) => Boolean(room.votes[p.id]));

    if (allVoted) {
      const tallyOutcome = tallyVotes(room);
      if (tallyOutcome.nextPhase === RoundPhase.DISCUSSION) {
        scheduleTurnTimeout(io, roomManager, room);
      }
      if (room.phase === RoundPhase.GAME_OVER) {
        const connectedPlayers = room.players.filter((p) => p.isConnected);
        const allReady =
          connectedPlayers.length > 0 &&
          connectedPlayers.every((p) => room.phaseAcks.includes(p.id));
        if (allReady) {
          roomManager.clearRoomTimers(room.code);
          resetRoomToLobby(room);
        }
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
      emitRoomError(
        socket,
        "Rematch hanya bisa dilakukan setelah ronde selesai.",
      );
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

  socket.on("return_to_lobby", ({ roomCode } = {}) => {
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
    if (room.phase !== RoundPhase.GAME_OVER) {
      emitRoomError(
        socket,
        "Kembali ke room tunggu hanya bisa saat ronde selesai.",
      );
      return;
    }

    if (!room.phaseAcks.includes(actor.id)) {
      room.phaseAcks.push(actor.id);
    }

    const connectedPlayers = room.players.filter((p) => p.isConnected);
    const allReady =
      connectedPlayers.length > 0 &&
      connectedPlayers.every((p) => room.phaseAcks.includes(p.id));

    if (allReady) {
      roomManager.clearRoomTimers(room.code);
      resetRoomToLobby(room);
    }

    roomManager.bumpVersion(room);
    emitSnapshot(io, roomManager, room);
  });

  socket.on("leave_room", ({ roomCode } = {}, cb) => {
    const code = normalizeRoomCode(roomCode) || boundRoomCode;
    if (!code) {
      cb?.({ ok: false });
      return;
    }

    const existingRoom = roomManager.getRoom(code);
    const leavingPlayer = existingRoom?.players.find(
      (p) => (boundPlayerId && p.id === boundPlayerId) || p.socketId === socket.id,
    );
    if (!leavingPlayer) {
      socket.leave(code);
      if (code === boundRoomCode) {
        boundRoomCode = null;
        boundPlayerId = null;
      }
      cb?.({ ok: true });
      return;
    }
    const leavingName = leavingPlayer.name || "Pemain";

    socket.leave(code);
    const updated = roomManager.removePlayer(code, leavingPlayer.id);
    if (code === boundRoomCode) {
      boundRoomCode = null;
      boundPlayerId = null;
    }
    if (!updated) {
      cb?.({ ok: true });
      return;
    }

    if (updated.phase !== RoundPhase.LOBBY) {
      if (updated.phase === RoundPhase.GAME_OVER) {
        recordRoundResultIfGameOver(updated);

        // <= 2 pemain tersisa: kembalikan ke lobby dengan host baru (sudah di-migrate oleh removePlayer)
        if (updated.players.length <= 2) {
          roomManager.clearRoomTimers(updated.code);
          resetRoomToLobby(updated);
          syncConfigToPlayerCount(updated);
          roomManager.bumpVersion(updated);
          io.to(updated.code).emit("returned_to_lobby", {
            roomCode: updated.code,
            reason: `${leavingName} keluar dari permainan. Pemain tersisa ${updated.players.length} (kurang dari 3), sehingga semua pemain dikembalikan ke room tunggu.`,
            timestamp: Date.now(),
          });
          emitSnapshot(io, roomManager, updated);
          cb?.({ ok: true });
          return;
        }

        // > 2 pemain tersisa: sesuaikan config & cek apakah semua yang tersisa siap ke lobby
        syncConfigToPlayerCount(updated);
        const connectedAfterLeave = updated.players.filter((p) => p.isConnected);
        const allReadyForLobby =
          connectedAfterLeave.length > 0 &&
          connectedAfterLeave.every((p) => updated.phaseAcks.includes(p.id));
        if (allReadyForLobby) {
          roomManager.clearRoomTimers(updated.code);
          resetRoomToLobby(updated);
        }
        roomManager.bumpVersion(updated);
        emitSnapshot(io, roomManager, updated);
        cb?.({ ok: true });
        return;
      }
      
      if (updated.players.length < 3) {
        roomManager.clearRoomTimers(updated.code);
        resetRoomToLobby(updated);
        roomManager.bumpVersion(updated);
        io.to(updated.code).emit("returned_to_lobby", {
          roomCode: updated.code,
          reason: `${leavingName} keluar dari permainan. Pemain tersisa ${updated.players.length} (kurang dari 3), sehingga permainan dikembalikan ke room tunggu.`,
          timestamp: Date.now(),
        });
        emitSnapshot(io, roomManager, updated);
        cb?.({ ok: true });
        return;
      }

      syncConfigToPlayerCount(updated);

      // Jika yang keluar adalah Undercover/Mr. White yang masih hidup,
      // coba alihkan perannya ke salah satu Civilian hidup agar permainan tetap berlanjut.
      const wasReassigned = tryReassignLeavingInfiltrator(
        io,
        roomManager,
        updated,
        leavingPlayer,
      );
      if (wasReassigned) {
        emitRoomNotice(
          io,
          updated,
          `${leavingName} keluar. Komposisi peran telah disesuaikan agar permainan tetap berjalan.`,
        );
      }

      if (updated.phase === RoundPhase.GAME_OVER) {
        recordRoundResultIfGameOver(updated);
        roomManager.bumpVersion(updated);
        emitSnapshot(io, roomManager, updated);
        cb?.({ ok: true });
        return;
      }

      if (
        updated.phase === RoundPhase.MR_WHITE_GUESS &&
        updated.pendingMrWhitePlayerId === leavingPlayer?.id
      ) {
        updated.pendingMrWhitePlayerId = null;
        const winnerAfterLeave = evaluateWinner(updated);
        if (winnerAfterLeave) {
          roomManager.clearPhaseTimeout(updated.code);
          roomManager.clearTurnTimeout(updated.code);
          updated.winner = winnerAfterLeave;
          updated.phase = RoundPhase.GAME_OVER;
          updated.phaseEndsAt = null;
          clearDiscussionTurns(updated);
          recordRoundResultIfGameOver(updated);
          io.to(updated.code).emit("room_error", {
            message: `${leavingName} keluar saat giliran tebakan. Ronde selesai!`,
          });
        } else {
          updated.roundNumber += 1;
          updated.votes = {};
          updated.phaseAcks = [];
          updated.phase = RoundPhase.DISCUSSION;
          updated.phaseEndsAt = updated.config.useTimer
            ? Date.now() + updated.config.timerSeconds * 1000
            : null;
          initDiscussionTurns(updated);
          scheduleTurnTimeout(io, roomManager, updated);
        }
        roomManager.bumpVersion(updated);
        emitSnapshot(io, roomManager, updated);
        cb?.({ ok: true });
        return;
      }

      const winner = evaluateWinner(updated);
      if (winner) {
        roomManager.clearPhaseTimeout(updated.code);
        roomManager.clearTurnTimeout(updated.code);
        updated.winner = winner;
        updated.phase = RoundPhase.GAME_OVER;
        updated.phaseEndsAt = null;
        updated.pendingMrWhitePlayerId = null;
        clearDiscussionTurns(updated);
        recordRoundResultIfGameOver(updated);
        roomManager.bumpVersion(updated);
        io.to(updated.code).emit("room_error", {
          message: `${leavingName} keluar dari permainan. Ronde berakhir otomatis!`,
        });
        emitSnapshot(io, roomManager, updated);
        cb?.({ ok: true });
        return;
      }

      if (updated.phase === RoundPhase.VOTING) {
        const voters = getVotingVoters(updated);
        const allVoted =
          voters.length > 0 &&
          voters.every((p) => Boolean(updated.votes[p.id]));
        if (allVoted) {
          roomManager.clearPhaseTimeout(updated.code);
          const tallyOutcome = tallyVotes(updated);

          if (tallyOutcome.nextPhase === RoundPhase.DISCUSSION) {
            scheduleTurnTimeout(io, roomManager, updated);
          }

          roomManager.bumpVersion(updated);
          emitSnapshot(io, roomManager, updated);
          if (tallyOutcome.nextPhase === RoundPhase.ELIMINATION_REVEAL) {
            scheduleEliminationAdvance(io, roomManager, updated);
          }
          cb?.({ ok: true });
          return;
        }
      }

      if (updated.phase === RoundPhase.DISCUSSION) {
        updated.turnOrder = Array.isArray(updated.turnOrder)
          ? updated.turnOrder.filter((id) => id !== leavingPlayer?.id)
          : [];
        if (updated.turnIndex >= updated.turnOrder.length) {
          updated.turnIndex = 0;
        }
        const aliveConnected = updated.players.filter(
          (p) => p.isAlive && p.isConnected,
        );
        if (aliveConnected.length <= 1) {
          roomManager.clearTurnTimeout(updated.code);
          updated.turnsComplete = false;
          updated.turnEndsAt = null;
        } else if (
          updated.turnOrder[updated.turnIndex] == null ||
          !updated.players.some(
            (p) => p.id === updated.turnOrder[updated.turnIndex] && p.isAlive,
          )
        ) {
          advanceChatTurn(io, roomManager, updated);
          cb?.({ ok: true });
          return;
        }
      }

      roomManager.bumpVersion(updated);
    }

    emitSnapshot(io, roomManager, updated);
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

      if (room.votes && room.votes[player.id]) {
        delete room.votes[player.id];
      }
      if (Array.isArray(room.phaseAcks)) {
        room.phaseAcks = room.phaseAcks.filter((id) => id !== player.id);
      }

      if (room.phase === RoundPhase.VOTING) {
        const voters = getVotingVoters(room); // isAlive && isConnected
        const allVoted =
          voters.length > 0 && voters.every((p) => Boolean(room.votes[p.id]));

        if (allVoted) {
          roomManager.clearPhaseTimeout(room.code);
          const tallyOutcome = tallyVotes(room);
          if (tallyOutcome.nextPhase === RoundPhase.DISCUSSION) {
            scheduleTurnTimeout(io, roomManager, room);
          }
          roomManager.bumpVersion(room);
          emitSnapshot(io, roomManager, room);
          if (tallyOutcome.nextPhase === RoundPhase.ELIMINATION_REVEAL) {
            scheduleEliminationAdvance(io, roomManager, room);
          }
          roomManager.scheduleHostMigration(
            room.code,
            player.id,
            (updatedRoom) => {
              emitSnapshot(io, roomManager, updatedRoom);
            },
          );
          return;
        }
      }

      if (room.phase === RoundPhase.DISCUSSION && !room.turnsComplete) {
        const orderBefore = Array.isArray(room.turnOrder) ? room.turnOrder : [];
        const prevIndex =
          room.turnIndex >= 0 && room.turnIndex < orderBefore.length
            ? room.turnIndex
            : -1;
        const currentSpeakerId = prevIndex >= 0 ? orderBefore[prevIndex] : null;

        if (Array.isArray(room.turnOrder)) {
          room.turnOrder = room.turnOrder.filter((id) => id !== player.id);
          if (room.turnOrder.length === 0) {
            room.turnIndex = 0;
          } else if (currentSpeakerId === player.id) {
            // Arahkan ke indeks sebelum geser agar advanceChatTurn melangkah ke speaker berikutnya.
            room.turnIndex =
              (prevIndex - 1 + room.turnOrder.length) % room.turnOrder.length;
          } else if (prevIndex >= 0) {
            const stillIndex = room.turnOrder.indexOf(currentSpeakerId);
            room.turnIndex = stillIndex >= 0 ? stillIndex : 0;
          }
        }

        const aliveConnected = room.players.filter(
          (p) => p.isAlive && p.isConnected,
        );
        if (aliveConnected.length <= 1) {
          roomManager.clearTurnTimeout(room.code);
          room.turnsComplete = false;
          room.turnEndsAt = null;
        } else if (
          currentSpeakerId === player.id ||
          !room.turnEndsAt ||
          room.turnEndsAt <= Date.now()
        ) {
          advanceChatTurn(io, roomManager, room);
          roomManager.scheduleHostMigration(
            room.code,
            player.id,
            (updatedRoom) => {
              emitSnapshot(io, roomManager, updatedRoom);
            },
          );
          return;
        }
      }

      if (room.phase === RoundPhase.GAME_OVER) {
        const connectedPlayers = room.players.filter((p) => p.isConnected);
        const allReady =
          connectedPlayers.length > 0 &&
          connectedPlayers.every((p) => room.phaseAcks.includes(p.id));
        if (allReady) {
          roomManager.clearRoomTimers(room.code);
          resetRoomToLobby(room);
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
