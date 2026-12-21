import "dotenv/config";

const rawOrigins =
  process.env.CORS_ORIGINS || "http://localhost:3000,http://localhost:5173";

export const env = {
  port: Number(process.env.PORT || 4000),
  corsOrigins: rawOrigins
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  roomTtlMs: Number(process.env.ROOM_TTL_MS || 2 * 60 * 60 * 1000),
  hostMigrationMs: Number(process.env.HOST_MIGRATION_MS || 15_000),
  eliminationRevealMs: Number(process.env.ELIMINATION_REVEAL_MS || 3_500),
  discussionTimerSeconds: Number(process.env.DISCUSSION_TIMER_SECONDS || 120),
};
