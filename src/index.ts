import { serve } from "@hono/node-server";
import { createGatewayApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, db, dispose } = createGatewayApp({ config });

const server = serve({
  fetch: app.fetch,
  port: config.port,
  hostname: config.host,
}, (info) => {
  console.log(`[bot-gateway] listening on http://${info.address}:${info.port}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  dispose();
  const closeIdle = () => {
    if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  };
  let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (idleSweepTimer !== null) clearInterval(idleSweepTimer);
    if (forceTimer !== null) clearTimeout(forceTimer);
    db.close();
    process.exit(0);
  };
  server.close(finish);
  closeIdle();
  // Periodically close keep-alive sockets as SSE EOFs flush and in-flight requests complete.
  idleSweepTimer = setInterval(closeIdle, 100);
  idleSweepTimer.unref();
  // Allow regular in-flight requests (e.g. worker pings) to drain within their configured timeout.
  const drainTimeoutMs = Math.max(config.workerTimeoutMs + 5_000, 10_000);
  forceTimer = setTimeout(() => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    finish();
  }, drainTimeoutMs);
  forceTimer.unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
