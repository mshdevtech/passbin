// Signaling in a Durable Object: one instance ("global") holds every signaling socket, so
// pairing codes, presence and room rotation work across rooms exactly like the Node dev server
// (same logic, @passbin/signal). Sockets use the hibernation API: the object can be evicted
// between messages without dropping connections, so its state lives in
//   - each socket's attachment (which tab it is, which room it's in), and
//   - Durable Object storage (members per room, retired room ids, pairing codes).
// App-level pings are answered by the runtime without waking the object.
import { DurableObject } from "cloudflare:workers";
import { Hub, type Conn, type ConnState, type Sock } from "@passbin/signal";

const PING = JSON.stringify({ type: "ping" });
const PONG = JSON.stringify({ type: "pong" });
/** Clients ping every 20 s; a socket silent for this long is treated as dead. */
const DEAD_AFTER_MS = 65_000;
const CHECK_EVERY_MS = 30_000;

type Attachment = ConnState & { openedAt: number };

export class Signal extends DurableObject {
  private hub: Hub;
  private conns = new Map<WebSocket, Conn>();
  /** Last message handled by this object per socket (pings answered by the runtime are tracked separately). */
  private lastSeen = new Map<WebSocket, number>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.hub = new Hub({ onConnChange: (c) => this.attach(c) });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(async () => {
      this.hub.load(await ctx.storage.list());
      const now = Date.now();
      for (const ws of ctx.getWebSockets()) {
        const a = ws.deserializeAttachment() as Attachment | null;
        this.conns.set(ws, a ? this.hub.restore(sock(ws), a) : this.hub.open(sock(ws), "unknown"));
        this.lastSeen.set(ws, now);
      }
    });
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket", { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const c = this.hub.open(sock(server), req.headers.get("CF-Connecting-IP") ?? "unknown");
    this.conns.set(server, c);
    this.lastSeen.set(server, Date.now());
    this.attach(c, server);
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** RPC from a room's object: host-only cloud changes. */
  provesHost(roomId: string, deviceId: string, secret: string): boolean {
    return this.hub.provesHost(roomId, deviceId, secret);
  }

  /** RPC from a room's object: was the room moved there by this server? */
  movedRoom(from: string, to: string): boolean {
    return this.hub.movedRoom(from, to);
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    const c = this.conn(ws);
    this.lastSeen.set(ws, Date.now());
    if (typeof msg !== "string" || msg.length > 64 * 1024) return ws.close(1009, "too big");
    this.hub.message(c, msg);
    this.flush();
  }

  async webSocketClose(ws: WebSocket) {
    this.drop(ws);
  }

  async webSocketError(ws: WebSocket) {
    this.drop(ws);
  }

  /** Heartbeat and housekeeping, every 30 s while any socket is open. */
  async alarm() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      const last = Math.max(auto, this.lastSeen.get(ws) ?? 0, (ws.deserializeAttachment() as Attachment | null)?.openedAt ?? 0);
      if (now - last > DEAD_AFTER_MS) {
        try {
          ws.close(4001, "heartbeat timeout");
        } catch {
          /* already gone */
        }
        this.drop(ws);
      }
    }
    this.hub.sweep();
    this.flush();
    await this.ensureAlarm();
  }

  private conn(ws: WebSocket): Conn {
    let c = this.conns.get(ws);
    if (!c) {
      const a = ws.deserializeAttachment() as Attachment | null;
      c = a ? this.hub.restore(sock(ws), a) : this.hub.open(sock(ws), "unknown");
      this.conns.set(ws, c);
    }
    return c;
  }

  private drop(ws: WebSocket) {
    const c = this.conns.get(ws);
    if (c) this.hub.close(c);
    this.conns.delete(ws);
    this.lastSeen.delete(ws);
    this.flush();
  }

  /** Save a connection's state on its socket, so it survives hibernation. */
  private attach(c: Conn, ws?: WebSocket) {
    const target = ws ?? [...this.conns].find(([, v]) => v === c)?.[0];
    if (!target) return;
    const prev = target.deserializeAttachment() as Attachment | null;
    const a: Attachment = { ip: c.ip, info: c.info, roomId: c.roomId, secret: c.secret, openedAt: prev?.openedAt ?? Date.now() };
    target.serializeAttachment(a);
  }

  /** Write what the hub changed. Not awaited: the output gate holds replies until it's durable. */
  private flush() {
    const { put, del } = this.hub.takeChanges();
    const keys = Object.keys(put);
    for (let i = 0; i < keys.length; i += 128) {
      void this.ctx.storage.put(Object.fromEntries(keys.slice(i, i + 128).map((k) => [k, put[k]])));
    }
    for (let i = 0; i < del.length; i += 128) void this.ctx.storage.delete(del.slice(i, i + 128));
  }

  private async ensureAlarm() {
    const busy = this.ctx.getWebSockets().length > 0 || this.hub.hasPendingCodes();
    if (!busy) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS);
  }
}

function sock(ws: WebSocket): Sock {
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
  };
}
