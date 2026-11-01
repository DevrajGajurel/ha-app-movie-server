const { createClient } = require("redis");

// Redis Cloud (and most hosted Redis) sits behind a proxy/NAT that drops
// idle TCP well before OS keepalives prove the socket is dead. node-redis's
// default TCP keepalive is not counted as Redis traffic, so a quiet
// connection eventually surfaces as `read ETIMEDOUT` and then reconnects.
// A real PING below that idle window keeps the proxy from pruning it.
const PING_INTERVAL_MS = 30 * 1000;
// API handlers must never block on a half-dead Redis socket - without a
// deadline, a single hung GET leaves /api/config and /api/movies hanging
// forever while the static dashboard still "loads".
const DEFAULT_OP_TIMEOUT_MS = 2000;

function createRedisClient(redisUrl, logTag) {
  const client = createClient({
    url: redisUrl,
    pingInterval: PING_INTERVAL_MS,
    socket: {
      connectTimeout: 10_000,
      reconnectStrategy: (retries) => Math.min(retries * 100, 3000),
    },
  });
  client.on("error", (err) => console.warn(`[${logTag}]`, err.message));
  return client;
}

async function withRedisTimeout(promise, ms = DEFAULT_OP_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Redis op timed out after ${ms}ms`);
          err.code = "REDIS_OP_TIMEOUT";
          reject(err);
        }, ms);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { createRedisClient, withRedisTimeout, DEFAULT_OP_TIMEOUT_MS };
