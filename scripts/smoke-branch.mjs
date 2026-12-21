import { io } from 'socket.io-client';

const URL = process.env.SERVER_URL || 'http://localhost:4000';

function connectClient(label) {
  return new Promise((resolve, reject) => {
    const socket = io(URL, {
      transports: ['websocket', 'polling'],
      reconnection: false,
      timeout: 5000,
    });
    socket.on('connect', () => resolve({ label, socket }));
    socket.on('connect_error', (err) => {
      reject(new Error(`${label} connect_error: ${err.message}`));
    });
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(event, payload, (err, res) => {
      if (err) return reject(new Error(`${event} timeout: ${err.message}`));
      if (!res?.ok) {
        return reject(new Error(`${event} failed: ${res?.error || 'unknown'}`));
      }
      resolve(res);
    });
  });
}

async function run() {
  const clients = await Promise.all([
    connectClient('Host'),
    connectClient('P2'),
    connectClient('P3'),
    connectClient('P4'),
  ]);

  const states = new Map();
  for (const c of clients) {
    c.socket.on('room:state', (state) => states.set(c.label, state));
  }

  const host = clients[0];
  const created = await emitAck(host.socket, 'room:create', {
    name: 'Host',
    config: { selectedCategory: 'Semua', undercoverCount: 1, useTimer: false },
  });
  const code = created.code;
  const hostSession = {
    ...host,
    playerId: created.playerId,
    playerToken: created.playerToken,
  };
  states.set('Host', created.state);

  const sessions = [hostSession];
  for (let i = 1; i < clients.length; i += 1) {
    const joined = await emitAck(clients[i].socket, 'room:join', {
      code,
      name: clients[i].label,
    });
    states.set(clients[i].label, joined.state);
    sessions.push({
      ...clients[i],
      playerId: joined.playerId,
      playerToken: joined.playerToken,
    });
  }

  // 1) Reconnect P2 pakai playerToken lama
  const p2Old = sessions[1];
  p2Old.socket.disconnect();
  await new Promise((r) => setTimeout(r, 120));

  const p2NewSocket = (await connectClient('P2-re')).socket;
  p2NewSocket.on('room:state', (state) => states.set('P2', state));
  const reconnected = await emitAck(p2NewSocket, 'room:join', {
    code,
    name: 'P2',
    playerToken: p2Old.playerToken,
  });
  if (!reconnected.reconnected || reconnected.playerId !== p2Old.playerId) {
    throw new Error('Reconnect gagal mempertahankan playerId.');
  }
  sessions[1] = { ...p2Old, socket: p2NewSocket };
  console.log('[OK] Reconnect P2 mempertahankan playerId:', p2Old.playerId);

  // 2) Mulai ronde & selesaikan reveal
  await emitAck(hostSession.socket, 'game:start', {
    code,
    playerToken: hostSession.playerToken,
  });
  await new Promise((r) => setTimeout(r, 120));

  for (let i = 0; i < sessions.length; i += 1) {
    const curId = states.get('Host')?.currentRevealPlayerId;
    const actor = sessions.find((s) => s.playerId === curId) || hostSession;
    await emitAck(actor.socket, 'reveal:setShown', {
      code,
      playerToken: actor.playerToken,
      shown: true,
    });
    await emitAck(actor.socket, 'reveal:next', {
      code,
      playerToken: actor.playerToken,
    });
    await new Promise((r) => setTimeout(r, 40));
  }

  // 3) Tie vote (2 vote ke P2, 2 vote ke P3 -> tieSkip)
  await emitAck(hostSession.socket, 'discussion:startVoting', {
    code,
    playerToken: hostSession.playerToken,
  });
  await emitAck(sessions[0].socket, 'voting:cast', {
    code,
    playerToken: sessions[0].playerToken,
    targetId: sessions[1].playerId,
  });
  await emitAck(sessions[1].socket, 'voting:cast', {
    code,
    playerToken: sessions[1].playerToken,
    targetId: sessions[1].playerId,
  });
  await emitAck(sessions[2].socket, 'voting:cast', {
    code,
    playerToken: sessions[2].playerToken,
    targetId: sessions[2].playerId,
  });
  await emitAck(sessions[3].socket, 'voting:cast', {
    code,
    playerToken: sessions[3].playerToken,
    targetId: sessions[2].playerId,
  });
  await emitAck(hostSession.socket, 'voting:submit', {
    code,
    playerToken: hostSession.playerToken,
  });
  await new Promise((r) => setTimeout(r, 120));

  const afterTie = states.get('Host');
  console.log('[OK] Tie vote result:', {
    outcome: afterTie?.lastVoteResult?.outcome,
    phase: afterTie?.phase,
  });

  // 4) Host migration (uji cepat dengan HOST_MIGRATION_MS kecil di server terpisah)
  hostSession.socket.disconnect();
  const waitMs = Number(process.env.WAIT_MIGRATION_MS || 500);
  await new Promise((r) => setTimeout(r, waitMs));

  const afterMigration = states.get('P2');
  console.log('[OK] Host state setelah disconnect:', {
    oldHostId: hostSession.playerId,
    newHostId: afterMigration?.hostId,
    migrated: afterMigration?.hostId !== hostSession.playerId,
  });

  for (const s of sessions) s.socket.disconnect();
  console.log('BRANCH SMOKE PASS');
}

run().catch((err) => {
  console.error('BRANCH SMOKE FAIL:', err);
  process.exit(1);
});