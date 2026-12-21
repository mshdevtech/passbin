// Local dev server: signaling over `ws` (logic in @passbin/signal, shared with the production
// Worker) and /api/* for the local cloud buffer (see cloud.ts). State is in memory.
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { Hub } from "@passbin/signal";
import { clientIp } from "./network";
import { cloudDir, serveCloud, serveReport } from "./cloud";

const PORT = Number(process.env.PORT ?? 8787);
const HEARTBEAT_MS = 15_000; // a dead tab disappears from peer lists within ~30 s

const hub = new Hub();

const http = createServer((req, res) => {
  if (req.url === "/health") return void res.end("ok");
  if (req.url === "/api/report") {
    return void serveReport(req, res, clientIp(req)).catch((e) => {
      console.error("report failed", e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }
  if (req.url?.startsWith("/api/")) {
    return void serveCloud(req, res).catch((e) => {
      console.error("cloud request failed", e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }
  res.statusCode = 404;
  res.end();
});

const wss = new WebSocketServer({ server: http, maxPayload: 64 * 1024 });

wss.on("connection", (ws, req) => {
  const conn = hub.open(
    {
      send: (data) => ws.readyState === WebSocket.OPEN && ws.send(data),
      close: (code, reason) => ws.close(code, reason),
    },
    clientIp(req),
  );

  // Heartbeat: tabs that vanish without a close frame (sleep, crash, network loss) get dropped.
  let alive = true;
  ws.on("pong", () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, HEARTBEAT_MS);

  ws.on("message", (raw) => {
    alive = true;
    hub.message(conn, raw.toString());
  });

  ws.on("close", () => {
    clearInterval(ping);
    hub.close(conn);
  });
});

setInterval(() => hub.sweep(), 60_000);

http.listen(PORT, () => console.log(`signaling on :${PORT}, local cloud buffer in ${cloudDir}`));
