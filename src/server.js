import express from "express";
import http from "node:http";
import cors from "cors";
import { Server } from "socket.io";
import { env } from "./config/env.js";
import { WordBank } from "./game/wordBank.js";
import { RoomManager } from "./game/roomManager.js";
import { registerHandlers } from "./sockets/registerHandlers.js";

const app = express();

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || env.corsOrigins.includes(origin)) return cb(null, true);
      return cb(new Error("Origin not allowed by CORS"));
    },
  }),
);
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "undercover-server", timestamp: Date.now() });
});

app.get("/api/categories", (_req, res) => {
  res.json({
    ok: true,
    categories: wordBank.categories(),
    totalPairs: wordBank.pairs.length,
  });
});

const server = http.createServer(app);
const io = new Server(server, {
  serveClient: false,
  cors: {
    origin: env.corsOrigins,
    methods: ["GET", "POST"],
  },
});

const wordBank = new WordBank();
const roomManager = new RoomManager({
  ttlMs: env.roomTtlMs,
  hostMigrationMs: env.hostMigrationMs,
  eliminationRevealMs: env.eliminationRevealMs,
});
roomManager.startCleanupInterval();

io.on("connection", (socket) => {
  registerHandlers(io, socket, roomManager, wordBank);
});

server.listen(env.port, () => {
  console.log(`undercover-server listening on http://localhost:${env.port}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, closing server...`);
  io.close(() => {
    server.close(() => process.exit(0));
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
