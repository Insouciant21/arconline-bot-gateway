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
  server.close(() => {
    db.close();
    process.exit(0);
  });
  closeIdle();
  // Re-sweep once SSE responses finish flushing EOF and transition to idle keep-alive sockets.
  const idleSweepTimer = setTimeout(closeIdle, 100);
  idleSweepTimer.unref();
  const forceTimer = setTimeout(() => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    db.close();
    process.exit(0);
  }, 3_000);
  forceTimer.unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
