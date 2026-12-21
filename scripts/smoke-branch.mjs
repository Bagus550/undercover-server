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

  for (const c of clients) {
    c.socket.on("room_snapshot", (dto) => snapshots.set(c.label, dto));
    c.socket.on("private_role", (secret) => privateRoles.set(c.label, secret));
  }

  const host = clients[0];
  const created = await authAck(host.socket, "create_room", {
    name: "Host",
    settings: {
      playerCount: 4,
      undercoverCount: 1,
      mrWhiteCount: 1,
      category: "Makanan & Minuman",
      useTimer: false,
    },
  });
  const roomCode = created.roomCode;
  const sessions = [
    {
      label: "Host",
      socket: host.socket,
      playerId: created.playerId,
      reconnectToken: created.reconnectToken,
    },
  ];

  for (let i = 1; i < clients.length; i += 1) {
    const joined = await authAck(clients[i].socket, "join_room", {
      roomCode,
      name: clients[i].label,
    });
    sessions.push({
      label: clients[i].label,
      socket: clients[i].socket,
      playerId: joined.playerId,
      reconnectToken: joined.reconnectToken,
    });
  }

  await waitFor(
    () => snapshots.get("Host")?.players?.length === 4,
    3000,
    "4 players joined",
  );

  // 1) Reconnect P2 using reconnect_room
  const p2Old = sessions[1];
  p2Old.socket.disconnect();
  await waitFor(
    () =>
      snapshots
        .get("Host")
        ?.players?.find((p) => p.id === p2Old.playerId)?.isConnected === false,
    3000,
    "P2 disconnected",
  );

  const p2NewSocket = (await connectClient("P2-re")).socket;
  p2NewSocket.on("room_snapshot", (dto) => snapshots.set("P2", dto));
  p2NewSocket.on("private_role", (secret) => privateRoles.set("P2", secret));
  p2NewSocket.emit("reconnect_room", {
    roomCode,
    playerId: p2Old.playerId,
    reconnectToken: p2Old.reconnectToken,
  });

  await waitFor(
    () =>
      snapshots
        .get("Host")
        ?.players?.find((p) => p.id === p2Old.playerId)?.isConnected === true,
    3000,
    "P2 reconnected",
  );
  sessions[1] = { ...p2Old, socket: p2NewSocket };
  console.log("[OK] Reconnect P2 mempertahankan playerId:", p2Old.playerId);

  // 2) Start game & verify reconnect also restores private_role
  sessions[0].socket.emit("start_game", { roomCode });
  await waitFor(
    () =>
      snapshots.get("Host")?.phase === "reveal" &&
      sessions.every((s) => privateRoles.has(s.label)),
    3000,
    "reveal phase",
  );

  // All advance reveal -> discussion
  for (const s of sessions) {
    s.socket.emit("advance_reveal", { roomCode });
  }
  await waitFor(
    () => snapshots.get("Host")?.phase === "discussion",
    3000,
    "discussion phase",
  );

  // 3) Tie vote (2 votes P2, 2 votes P3 -> tieSkip back to discussion, roundNumber=2)
  sessions[0].socket.emit("start_voting", { roomCode });
  await waitFor(
    () => snapshots.get("Host")?.phase === "voting",
    3000,
    "voting phase",
  );

  sessions[0].socket.emit("submit_vote", {
    roomCode,
    targetPlayerId: sessions[1].playerId,
  });
  sessions[1].socket.emit("submit_vote", {
    roomCode,
    targetPlayerId: sessions[1].playerId,
  });
  sessions[2].socket.emit("submit_vote", {
    roomCode,
    targetPlayerId: sessions[2].playerId,
  });
  sessions[3].socket.emit("submit_vote", {
    roomCode,
    targetPlayerId: sessions[2].playerId,
  });

  await waitFor(
    () =>
      snapshots.get("Host")?.phase === "discussion" &&
      snapshots.get("Host")?.lastVoteResult?.outcome === "tieSkip",
    3000,
    "tieSkip back to discussion",
  );

  const afterTie = snapshots.get("Host");
  console.log("[OK] Tie vote result:", {
    outcome: afterTie.lastVoteResult.outcome,
    phase: afterTie.phase,
    roundNumber: afterTie.roundNumber,
  });

  // 4) Host migration
  const oldHostId = sessions[0].playerId;
  sessions[0].socket.disconnect();
  const waitMs = Number(process.env.WAIT_MIGRATION_MS || 2000);
  await waitFor(
    () => snapshots.get("P2")?.hostId !== oldHostId,
    waitMs,
    "host migration",
  );
  console.log("[OK] Host migrated:", {
    oldHostId,
    newHostId: snapshots.get("P2").hostId,
  });

  for (const s of sessions) s.socket.disconnect();
  console.log("BRANCH SMOKE PASS");
}

run().catch((err) => {
  console.error("BRANCH SMOKE FAIL:", err);
  process.exit(1);
});
