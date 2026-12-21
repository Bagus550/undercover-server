import { io } from "socket.io-client";

const URL = process.env.SERVER_URL || "http://localhost:4000";

function connectClient(label) {
  return new Promise((resolve, reject) => {
    const socket = io(URL, {
      transports: ["websocket", "polling"],
      reconnection: false,
      timeout: 5000,
    });
    socket.on("connect", () => resolve({ label, socket }));
    socket.on("connect_error", (err) => {
      reject(new Error(`${label} connect_error: ${err.message}`));
    });
  });
}

function authAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(event, payload, (err, res) => {
      if (err) return reject(new Error(`${event} timeout: ${err.message}`));
      if (!res?.ok) {
        return reject(new Error(`${event} failed: ${res?.message || "unknown"}`));
      }
      resolve(res);
    });
  });
}

function waitFor(conditionFn, timeoutMs = 5000, label = "condition") {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const value = conditionFn();
      if (value) {
        clearInterval(timer);
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timeout waiting for ${label}`));
      }
    }, 25);
  });
}

async function run() {
  const clients = await Promise.all([
    connectClient("Host"),
    connectClient("P2"),
    connectClient("P3"),
    connectClient("P4"),
  ]);

  const snapshots = new Map();
  const privateRoles = new Map();
  const errors = [];

  for (const c of clients) {
    c.socket.on("room_snapshot", (dto) => {
      snapshots.set(c.label, dto);
    });
    c.socket.on("private_role", (secret) => {
      privateRoles.set(c.label, secret);
    });
    c.socket.on("room_error", (err) => {
      errors.push({ label: c.label, message: err?.message });
    });
  }

  const hostClient = clients[0];
  const created = await authAck(hostClient.socket, "create_room", {
    name: "Host",
    avatarEmoji: "🕵️",
    avatarColorValue: 0xff005c55,
    settings: {
      playerCount: 4,
      undercoverCount: 1,
      mrWhiteCount: 1,
      category: "Makanan & Minuman",
      useTimer: true,
    },
  });

  const roomCode = created.roomCode;
  const sessions = [
    {
      label: "Host",
      socket: hostClient.socket,
      playerId: created.playerId,
      reconnectToken: created.reconnectToken,
    },
  ];

  for (let i = 1; i < clients.length; i += 1) {
    const c = clients[i];
    const joined = await authAck(c.socket, "join_room", {
      roomCode,
      name: c.label,
      avatarEmoji: "🦊",
      avatarColorValue: 0xffba0035,
    });
    sessions.push({
      label: c.label,
      socket: c.socket,
      playerId: joined.playerId,
      reconnectToken: joined.reconnectToken,
    });
  }

  await waitFor(
    () => snapshots.get("Host")?.players?.length === 4,
    3000,
    "4 players in lobby snapshot",
  );
  console.log(`Room ${roomCode} siap dengan 4 pemain.`);

  // Verify no secret leakage in lobby snapshot
  const lobbySnap = snapshots.get("Host");
  if (lobbySnap.players.some((p) => "role" in p || "secretWord" in p)) {
    throw new Error("LEAK: role/secretWord muncul di players[] snapshot lobby.");
  }

  // Start game
  hostClient.socket.emit("start_game", { roomCode });
  await waitFor(
    () =>
      snapshots.get("Host")?.phase === "reveal" &&
      sessions.every((s) => privateRoles.has(s.label)),
    3000,
    "reveal phase and private roles",
  );

  for (const s of sessions) {
    const snap = snapshots.get(s.label);
    if (snap.players.some((p) => "role" in p || "secretWord" in p)) {
      throw new Error(`LEAK: snapshot untuk ${s.label} memuat role/secretWord.`);
    }
    const secret = privateRoles.get(s.label);
    console.log(
      `  [${s.label}] phase=${snap.phase} role=${secret.role} word=${secret.secretWord}`,
    );
  }

  // Every player confirms reveal -> auto transition to discussion
  for (const s of sessions) {
    s.socket.emit("advance_reveal", { roomCode });
  }
  await waitFor(
    () => snapshots.get("Host")?.phase === "discussion",
    3000,
    "discussion phase",
  );
  if (!snapshots.get("Host").phaseEndsAtEpochMs) {
    throw new Error("phaseEndsAtEpochMs seharusnya terisi saat useTimer=true.");
  }

  // Host starts voting
  hostClient.socket.emit("start_voting", { roomCode });
  await waitFor(
    () => snapshots.get("Host")?.phase === "voting",
    3000,
    "voting phase",
  );

  // Vote out P2 unanimously -> auto tally -> eliminationReveal
  const target = sessions[1];
  for (let i = 0; i < sessions.length; i += 1) {
    sessions[i].socket.emit("submit_vote", {
      roomCode,
      targetPlayerId: target.playerId,
    });
    if (i < sessions.length - 1) {
      await waitFor(
        () => snapshots.get("Host")?.submittedVoterIds?.length === i + 1,
        3000,
        `submittedVoterIds=${i + 1}`,
      );
      if (Object.keys(snapshots.get("Host").votes).length !== 0) {
        throw new Error("LEAK: votes map seharusnya kosong sebelum reveal.");
      }
    }
  }

  await waitFor(
    () => snapshots.get("Host")?.phase === "eliminationReveal",
    3000,
    "eliminationReveal phase",
  );

  const elimSnap = snapshots.get("Host");
  console.log("Setelah voting:", {
    phase: elimSnap.phase,
    outcome: elimSnap.lastVoteResult?.outcome,
    eliminatedId: elimSnap.lastEliminatedPlayerId,
    votesRevealed: Object.keys(elimSnap.votes).length,
  });

  if (errors.length > 0) {
    throw new Error(`Unexpected room_error: ${JSON.stringify(errors)}`);
  }

  // Leave room cleanly
  for (const s of sessions) {
    s.socket.emit("leave_room", { roomCode });
    s.socket.disconnect();
  }
  console.log("SMOKE TEST PASS");
}

run().catch((err) => {
  console.error("SMOKE TEST FAIL:", err);
  process.exit(1);
});
