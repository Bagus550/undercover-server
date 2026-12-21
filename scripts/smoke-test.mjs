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

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(event, payload, (err, res) => {
      if (err) return reject(new Error(`${event} timeout: ${err.message}`));
      if (!res?.ok) {
        return reject(new Error(`${event} failed: ${res?.error || "unknown"}`));
      }
      resolve(res);
    });
  });
}

async function run() {
  const clients = await Promise.all([
    connectClient("Host"),
    connectClient("P2"),
    connectClient("P3"),
    connectClient("P4"),
  ]);

  const states = new Map();
  for (const c of clients) {
    c.socket.on("room:state", (state) => {
      states.set(c.label, state);
    });
  }

  const hostClient = clients[0];
  const created = await emitAck(hostClient.socket, "room:create", {
    name: "Host",
    config: {
      selectedCategory: "Makanan & Minuman",
      undercoverCount: 1,
      useTimer: false,
    },
  });

  const code = created.code;
  const hostId = created.playerId;
  const hostToken = created.playerToken;
  states.set("Host", created.state);

  const sessions = [
    {
      label: "Host",
      socket: hostClient.socket,
      playerId: hostId,
      playerToken: hostToken,
    },
  ];

  for (let i = 1; i < clients.length; i += 1) {
    const c = clients[i];
    const joined = await emitAck(c.socket, "room:join", {
      code,
      name: c.label,
    });
    states.set(c.label, joined.state);
    sessions.push({
      label: c.label,
      socket: c.socket,
      playerId: joined.playerId,
      playerToken: joined.playerToken,
    });
  }

  console.log(`Room ${code} siap dengan ${sessions.length} pemain.`);

  await emitAck(hostClient.socket, "game:start", {
    code,
    playerToken: hostToken,
  });
  await new Promise((r) => setTimeout(r, 150));

  for (const s of sessions) {
    const st = states.get(s.label);
    const leaked = st.players.filter(
      (p) => p.id !== s.playerId && p.secretWord !== null,
    );
    if (leaked.length > 0) {
      throw new Error(
        `LEAK terdeteksi pada ${s.label}: ${JSON.stringify(leaked)}`,
      );
    }
    const me = st.players.find((p) => p.id === s.playerId);
    console.log(
      `  [${s.label}] phase=${st.phase} role=${me?.role} word=${me?.secretWord}`,
    );
  }

  for (let i = 0; i < sessions.length; i += 1) {
    const currentState = states.get("Host");
    const currentId = currentState?.currentRevealPlayerId;
    const actor = sessions.find((s) => s.playerId === currentId) || sessions[0];
    await emitAck(actor.socket, "reveal:setShown", {
      code,
      playerToken: actor.playerToken,
      shown: true,
    });
    await emitAck(actor.socket, "reveal:next", {
      code,
      playerToken: actor.playerToken,
    });
    await new Promise((r) => setTimeout(r, 50));
  }

  const latestHost = states.get("Host");
  console.log("Before startVoting:", {
    phase: latestHost?.phase,
    stateHostId: latestHost?.hostId,
    expectedHostId: hostId,
  });

  await emitAck(hostClient.socket, "discussion:startVoting", {
    code,
    playerToken: hostToken,
  });

  const target = sessions[1];
  for (const s of sessions) {
    await emitAck(s.socket, "voting:cast", {
      code,
      playerToken: s.playerToken,
      targetId: target.playerId,
    });
  }

  await emitAck(hostClient.socket, "voting:submit", {
    code,
    playerToken: hostToken,
  });
  await new Promise((r) => setTimeout(r, 150));

  const postVote = states.get("Host");
  console.log("Setelah voting:", {
    phase: postVote?.phase,
    outcome: postVote?.lastVoteResult?.outcome,
    eliminatedId: postVote?.lastEliminatedPlayerId,
    winner: postVote?.winner,
  });

  for (const c of clients) c.socket.disconnect();
  console.log("SMOKE TEST PASS");
}

run().catch((err) => {
  console.error("SMOKE TEST FAIL:", err);
  process.exit(1);
});
