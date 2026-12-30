import { serve } from "@hono/node-server";
import { createGatewayApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, db, requestMonitor, beginDrain, drainAndDispose } = createGatewayApp({ config });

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
  beginDrain();

  const closeIdle = () => {
    if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  };
  let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  let finalized = false;

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    if (idleSweepTimer !== null) clearInterval(idleSweepTimer);
    if (forceTimer !== null) clearTimeout(forceTimer);
    requestMonitor.flush();
    db.close();
    process.exit(0);
  };

  // Stop listening for new HTTP connections; existing requests drain naturally.
  server.close();

  const drainTimeoutMs = Math.max(config.workerTimeoutMs + 5_000, 10_000);
  void drainAndDispose(drainTimeoutMs).then(() => {
    closeIdle();
    server.close(() => finalize());
    closeIdle();
    idleSweepTimer = setInterval(closeIdle, 100);
    idleSweepTimer.unref();
  });

  forceTimer = setTimeout(() => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    finalize();
  }, drainTimeoutMs + 3_000);
  forceTimer.unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
